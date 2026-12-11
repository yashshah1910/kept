/**
 * The one guarded path from a settlement plan to a Squads proposal, shared by `npm run settle`
 * and the autonomous agent loop. Every refusal is an outcome, not an exception.
 */
import { join } from "node:path";
import { DATA_DIR } from "../env.ts";
import { tryLock } from "../lock.ts";
import { fromMicro } from "../sla/score.ts";
import type { Mandate } from "../sla/types.ts";
import { readLedger, writeLedger, type Plan } from "./plan.ts";
import { ensureProposal, explorer, findPeriodOnChain, loadState, proposePayment } from "./squads.ts";

/** A pending entry not on chain after this long never landed (a blockhash expires in about a minute). */
export const STALE_PENDING_MS = 10 * 60_000;

export type Outcome =
  | { kind: "already"; detail: string }
  | { kind: "recovered"; detail: string }
  | { kind: "refused"; detail: string }
  | { kind: "blocked"; detail: string; reasons: string[] }
  | { kind: "nothing"; detail: string }
  | { kind: "dry_run"; detail: string }
  | { kind: "proposed"; detail: string; transactionIndex: string; links: string[] };

export async function settle(m: Mandate, plan: Plan, start: number, end: number, opts: { dryRun: boolean }): Promise<Outcome> {
  if (opts.dryRun) return settleLocked(m, plan, start, end, opts);
  // One proposer per mandate at a time: the ledger check, the chain check and the proposal happen under this lock.
  const lock = tryLock(join(DATA_DIR, "settlements", `${m.id}.lock`));
  if (!lock.ok) return { kind: "refused", detail: `another process (pid ${lock.holder}) is settling ${m.id}; try again when it finishes` };
  try {
    return await settleLocked(m, plan, start, end, opts);
  } finally {
    lock.release();
  }
}

async function settleLocked(m: Mandate, plan: Plan, start: number, end: number, opts: { dryRun: boolean }): Promise<Outcome> {
  const ledger = readLedger(m);
  const prior = ledger[plan.periodId];
  const overlap = Object.values(ledger).find((e) => {
    const [a, b] = e.periodId.split(":").slice(1).join(":").split("/").map(Date.parse);
    return e.periodId !== plan.periodId && a < end && start < b;
  });
  // A previous run stopped between writing "pending" and recording the proposal. Ask the chain.
  let retryStale = false;
  if (prior?.status === "pending") {
    const state = loadState();
    const found = state ? await findPeriodOnChain(state, plan.periodId) : null;
    if (found && state) {
      // Proposals made before they were atomic could land without their proposal account: create it now.
      const { proposal, created } = await ensureProposal(state, BigInt(found));
      writeLedger(m, { ...prior, status: "proposed", transactionIndex: found, proposal, ...(created ? { proposalSig: created } : {}) }, { replace: true });
      return { kind: "recovered", detail: `the chain already has transaction #${found} for this period${created ? "; its missing proposal was created now" : ""}; ledger updated` };
    }
    // Not on chain, and long past any blockhash it could have used: it never landed, so it is safe to retry.
    if (Date.now() - Date.parse(prior.at) < STALE_PENDING_MS)
      return { kind: "refused", detail: `a proposal for this period was started at ${prior.at} and is not on chain yet; it will be retried after ${STALE_PENDING_MS / 60_000} minutes if it never lands.` };
    retryStale = true;
  }
  if (prior && !retryStale) return { kind: "already", detail: `already proposed for this period: proposal #${prior.transactionIndex} (${explorer("address", prior.proposal)})` };
  if (overlap) return { kind: "refused", detail: `this period overlaps ${overlap.periodId}, which already has proposal #${overlap.transactionIndex}` };
  if (plan.blocked.length) return { kind: "blocked", detail: plan.blocked.join(" "), reasons: plan.blocked };
  if (plan.amountMicro <= 0n) return { kind: "nothing", detail: "nothing payable for this period; no proposal created" };
  if (opts.dryRun)
    return { kind: "dry_run", detail: `DRY_RUN: would propose ${fromMicro(plan.amountMicro).toFixed(6)} test USDC from the Squads vault to the payee. Set DRY_RUN=0 to create the devnet proposal.` };
  const state = loadState();
  if (!state) return { kind: "refused", detail: "no Squads multisig yet. Run: npm run squads -- setup" };
  // The chain is the source of truth: never propose twice for a period, even if the local ledger was lost.
  const onChain = await findPeriodOnChain(state, plan.periodId);
  if (onChain) return { kind: "refused", detail: `the multisig already holds transaction #${onChain} for this period. Ledger not updated; reconcile by hand.` };
  const base = { periodId: plan.periodId, amountMicro: plan.amountMicro.toString(), reportSha256: plan.final.sha256!, at: new Date().toISOString() };
  writeLedger(m, { ...base, status: "pending", transactionIndex: "", proposal: "", createSig: "", proposalSig: "" }, { replace: retryStale });
  const p = await proposePayment(state, plan.amountMicro, plan.memo);
  writeLedger(m, { ...base, status: "proposed", transactionIndex: p.transactionIndex, proposal: p.proposal, createSig: p.createSig, proposalSig: p.proposalSig }, { replace: true });
  return {
    kind: "proposed",
    transactionIndex: p.transactionIndex,
    links: [explorer("tx", p.createSig)],
    detail: `proposed ${fromMicro(plan.amountMicro).toFixed(6)} test USDC as multisig transaction #${p.transactionIndex} (devnet; the vault transaction and its proposal in one transaction). The agent cannot approve it; two human approvers must.`,
  };
}
