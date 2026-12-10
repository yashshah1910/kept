/**
 * npm run settle -- <mandate-id> [--from ISO] [--to ISO] [--approve-reclass] [--accept-unresolved] [--accept-inventory] [--accept-thin-evidence]
 *
 * Plans the period's payment and, only when DRY_RUN=0, has the agent propose it
 * in the Squads devnet multisig. The agent can propose; humans approve and execute.
 */
import "../env.ts";
import { loadMandate } from "../sla/mandate.ts";
import { defaultPeriod, summarize } from "../report.ts";
import { fromMicro, slotStart } from "../sla/score.ts";
import { planSettlement, readLedger, writeLedger } from "../settle/plan.ts";
import { explorer, loadState, proposePayment } from "../settle/squads.ts";

const args = process.argv.slice(2);
const id = args.find((a) => !a.startsWith("--") && !/^\d{4}-/.test(a)) ?? "kmno-illustrative";
const opt = (k: string) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
const m = loadMandate(id);
const def = defaultPeriod(m);
const start = opt("--from") ? Date.parse(opt("--from")!) : def.start;
// Default end: the last full hour of data, so re-running within the hour plans the
// same period. Never past the last sample: empty future slots would read as missing evidence.
const lastHour = slotStart(def.end, 60);
const end = opt("--to") ? Math.min(Date.parse(opt("--to")!), def.end) : lastHour > def.start ? lastHour : def.end;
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
const p = await proposePayment(state, plan.amountMicro, plan.memo);
writeLedger(m, {
  periodId: plan.periodId, amountMicro: plan.amountMicro.toString(), reportSha256: plan.final.sha256!, transactionIndex: p.transactionIndex,
  proposal: p.proposal, createSig: p.createSig, proposalSig: p.proposalSig, at: new Date().toISOString(),
});
console.log(`\nProposed as multisig transaction #${p.transactionIndex} (devnet).`);
console.log(`  vault transaction ${explorer("tx", p.createSig)}`);
console.log(`  proposal          ${explorer("tx", p.proposalSig)}`);
console.log(`The agent cannot approve it. Two human approvers must: npm run squads -- approve ${p.transactionIndex} a, then b, then execute.`);
