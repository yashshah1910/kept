/**
 * npm run settle -- <mandate-id> [--from ISO --to ISO] [--approve-reclass] [--accept-unresolved] [--accept-inventory] [--accept-thin-evidence]
 *
 * Default period: the latest fully elapsed settlement period (mandate.settlement_period_hours, aligned to UTC
 * midnight). --from/--to settle an explicit window instead, e.g. for a demo on a few hours of data.
 *
 * Plans the period's payment and, only when DRY_RUN=0, has the agent propose it
 * in the Squads devnet multisig. The agent can propose; humans approve and execute.
 */
import "../env.ts";
import { loadMandate } from "../sla/mandate.ts";
import { defaultPeriod, latestClosedPeriod, summarize } from "../report.ts";
import { fromMicro } from "../sla/score.ts";
import { planSettlement, readLedger, writeLedger } from "../settle/plan.ts";
import { explorer, findPeriodOnChain, loadState, proposePayment } from "../settle/squads.ts";

const args = process.argv.slice(2);
const id = args.find((a) => !a.startsWith("--") && !/^\d{4}-/.test(a)) ?? "kmno-illustrative";
const opt = (k: string) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
const m = loadMandate(id);
const def = defaultPeriod(m);
let start: number, end: number;
if (opt("--from") || opt("--to")) {
  start = opt("--from") ? Date.parse(opt("--from")!) : def.start;
  // Never past the last sample: empty future slots would read as missing evidence.
  end = opt("--to") ? Math.min(Date.parse(opt("--to")!), def.end) : def.end;
} else {
  const closed = latestClosedPeriod(m);
  if (!closed) {
    console.log(`No ${m.settlement_period_hours ?? 24}h settlement period has closed yet in the collected data. Pass --from/--to to settle an explicit window.`);
    process.exit(0);
  }
  ({ start, end } = closed);
}
const dryRun = process.env.DRY_RUN !== "0";

const plan = planSettlement(m, start, end, { approveReclass: args.includes("--approve-reclass"), acceptUnresolved: args.includes("--accept-unresolved"), acceptInventory: args.includes("--accept-inventory"), acceptThinEvidence: args.includes("--accept-thin-evidence") });
console.log(summarize(plan.final));
console.log("");
for (const v of plan.final.verdicts ?? []) console.log(`verdict  ${v.venue} ${v.start}: ${v.classification}${v.applied ? " (slots excused)" : ""}`);
for (const u of plan.unresolved) console.log(`UNRESOLVED ${u.venue} ${u.start}: ${u.reason}`);
console.log(`base payable ${fromMicro(plan.base.score.payout.payable_micro).toFixed(6)} → after verdicts ${fromMicro(plan.amountMicro).toFixed(6)} USDC (shift ${(plan.shift * 100).toFixed(1)}% of retainer)`);
console.log(`report   ${plan.reportPath}`);
console.log(`memo     ${plan.memo}`);

const ledger = readLedger(m);
const prior = ledger[plan.periodId];
const overlap = Object.values(ledger).find((e) => {
  const [a, b] = e.periodId.split(":").slice(1).join(":").split("/").map(Date.parse);
  return e.periodId !== plan.periodId && a < end && start < b;
});
if (prior?.status === "pending") {
  // A previous run crashed between writing "pending" and recording the proposal. Ask the chain.
  const state = loadState();
  const found = state ? await findPeriodOnChain(state, plan.periodId) : null;
  if (found) {
    writeLedger(m, { ...prior, status: "proposed", transactionIndex: found }, { replace: true });
    console.log(`\nRecovered: the chain already has proposal #${found} for this period. Ledger updated; nothing else to do.`);
    process.exit(0);
  }
  console.error(`\nREFUSED: a proposal for this period was started at ${prior.at} and is not on chain. Check the multisig, then delete the pending entry from data/settlements/${m.id}.json to retry.`);
  process.exit(2);
}
if (prior) {
  console.log(`\nAlready proposed for this period: proposal #${prior.transactionIndex} (${explorer("address", prior.proposal)}). Nothing to do.`);
  process.exit(0);
}
if (overlap) {
  console.error(`\nREFUSED: this period overlaps ${overlap.periodId}, which already has proposal #${overlap.transactionIndex}.`);
  process.exit(2);
}
if (plan.blocked.length) {
  console.error("\nBLOCKED:\n  " + plan.blocked.join("\n  "));
  process.exit(2);
}
if (plan.amountMicro <= 0n) {
  console.log("\nNothing payable for this period; no proposal created.");
  process.exit(0);
}
if (dryRun) {
  console.log(`\nDRY_RUN: would propose ${fromMicro(plan.amountMicro).toFixed(6)} test USDC from the Squads vault to the payee. Set DRY_RUN=0 to create the devnet proposal.`);
  process.exit(0);
}
const state = loadState();
if (!state) {
  console.error("\nNo Squads multisig yet. Run: npm run squads -- setup");
  process.exit(2);
}
// The chain is the source of truth: never propose twice for a period, even if the local ledger was lost.
const onChain = await findPeriodOnChain(state, plan.periodId);
if (onChain) {
  console.error(`\nREFUSED: the multisig already holds transaction #${onChain} for this period. Ledger not updated; reconcile by hand.`);
  process.exit(2);
}
const base = { periodId: plan.periodId, amountMicro: plan.amountMicro.toString(), reportSha256: plan.final.sha256!, at: new Date().toISOString() };
writeLedger(m, { ...base, status: "pending", transactionIndex: "", proposal: "", createSig: "", proposalSig: "" });
const p = await proposePayment(state, plan.amountMicro, plan.memo);
writeLedger(m, { ...base, status: "proposed", transactionIndex: p.transactionIndex, proposal: p.proposal, createSig: p.createSig, proposalSig: p.proposalSig }, { replace: true });
console.log(`\nProposed as multisig transaction #${p.transactionIndex} (devnet).`);
console.log(`  vault transaction ${explorer("tx", p.createSig)}`);
console.log(`  proposal          ${explorer("tx", p.proposalSig)}`);
console.log(`The agent cannot approve it. Two human approvers must: npm run squads -- approve ${p.transactionIndex} a, then b, then execute.`);
