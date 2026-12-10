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
import { explorer, findPeriodOnChain, loadState, proposePayment } from "./squads.ts";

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
  if (prior?.status === "pending") {
    // A previous run stopped between writing "pending" and recording the proposal. Ask the chain.
    const state = loadState();
    const found = state ? await findPeriodOnChain(state, plan.periodId) : null;
    if (found) {
      writeLedger(m, { ...prior, status: "proposed", transactionIndex: found }, { replace: true });
      return { kind: "recovered", detail: `the chain already has proposal #${found} for this period; ledger updated` };
    }
    return { kind: "refused", detail: `a proposal for this period was started at ${prior.at} and is not on chain. Check the multisig, then delete the pending entry from data/settlements/${m.id}.json to retry.` };
  }
  if (prior) return { kind: "already", detail: `already proposed for this period: proposal #${prior.transactionIndex} (${explorer("address", prior.proposal)})` };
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
  writeLedger(m, { ...base, status: "pending", transactionIndex: "", proposal: "", createSig: "", proposalSig: "" });
  const p = await proposePayment(state, plan.amountMicro, plan.memo);
  writeLedger(m, { ...base, status: "proposed", transactionIndex: p.transactionIndex, proposal: p.proposal, createSig: p.createSig, proposalSig: p.proposalSig }, { replace: true });
  return {
    kind: "proposed",
    transactionIndex: p.transactionIndex,
    links: [explorer("tx", p.createSig), explorer("tx", p.proposalSig)],
    detail: `proposed ${fromMicro(plan.amountMicro).toFixed(6)} test USDC as multisig transaction #${p.transactionIndex} (devnet). The agent cannot approve it; two human approvers must.`,
  };
}
