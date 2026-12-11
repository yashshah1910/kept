/**
 * npm run settle -- <mandate-id> [--period YYYY-MM-DD | --from ISO --to ISO] [--approve-reclass] [--accept-unresolved] [--accept-inventory] [--accept-thin-evidence]
 *
 * Default period: the latest fully elapsed settlement period (mandate.settlement_period_hours, aligned to UTC
 * midnight). --from/--to settle an explicit window instead, e.g. for a demo on a few hours of data.
 *
 * Plans the period's payment and, only when DRY_RUN=0, has the agent propose it
 * in the Squads devnet multisig. The agent can propose; humans approve and execute.
 */
import "../env.ts";
import { loadMandate } from "../sla/mandate.ts";
import { closedPeriods, defaultPeriod, latestClosedPeriod, summarize } from "../report.ts";
import { fromMicro } from "../sla/score.ts";
import { planSettlement } from "../settle/plan.ts";
import { settle } from "../settle/propose.ts";

const args = process.argv.slice(2);
const id = args.find((a) => !a.startsWith("--") && !/^\d{4}-/.test(a)) ?? "kmno-illustrative";
const opt = (k: string) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
let m = loadMandate(id);
const def = defaultPeriod(m, { closedSlots: true });
let start: number, end: number;
const dryRun = process.env.DRY_RUN !== "0";
if ((opt("--from") || opt("--to")) && !dryRun) {
  // The retainer is per settlement period. An arbitrary window would pay a full period's formula for a
  // fragment of it, and then block the real period as overlapping. Windows are for previews only.
  console.error("REFUSED: --from/--to is a dry-run preview. Real proposals are made only for whole settlement periods (mandate.settlement_period_hours).");
  process.exit(2);
}
if (opt("--period")) {
  // An earlier closed period, e.g. one the agent could not settle because a guardrail needs a human.
  const want = Date.parse(`${opt("--period")}T00:00:00Z`);
  const p = closedPeriods(m, 366).find((x) => x.start === want);
  if (!p) {
    console.error(`REFUSED: ${opt("--period")} is not a closed ${m.settlement_period_hours ?? 24}h settlement period starting at 00:00 UTC in the collected data.`);
    process.exit(2);
  }
  ({ start, end } = p);
} else if (opt("--from") || opt("--to")) {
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

m = loadMandate(id, start); // the terms in force for this period, not the latest
const plan = planSettlement(m, start, end, { approveReclass: args.includes("--approve-reclass"), acceptUnresolved: args.includes("--accept-unresolved"), acceptInventory: args.includes("--accept-inventory"), acceptThinEvidence: args.includes("--accept-thin-evidence") });
console.log(summarize(plan.final));
console.log("");
for (const v of plan.final.verdicts ?? []) console.log(`verdict  ${v.venue} ${v.start}: ${v.classification}${v.applied ? " (slots excused)" : ""}`);
for (const u of plan.unresolved) console.log(`UNRESOLVED ${u.venue} ${u.start}: ${u.reason}`);
console.log(`base payable ${fromMicro(plan.base.score.payout.payable_micro).toFixed(6)} → after verdicts ${fromMicro(plan.amountMicro).toFixed(6)} USDC (shift ${(plan.shift * 100).toFixed(1)}% of retainer)`);
console.log(`report   ${plan.reportPath}`);
console.log(`memo     ${plan.memo}`);

const o = await settle(m, plan, start, end, { dryRun });
const out = o.kind === "refused" || o.kind === "blocked" ? console.error : console.log;
if (o.kind === "blocked") out("\nBLOCKED:\n  " + o.reasons.join("\n  "));
else out(`\n${o.kind === "refused" ? "REFUSED: " : ""}${o.detail}`);
if (o.kind === "proposed") {
  for (const l of o.links) console.log(`  ${l}`);
  console.log(`Approve with: npm run squads -- approve ${o.transactionIndex} a, then b, then execute.`);
}
process.exit(o.kind === "refused" || o.kind === "blocked" ? 2 : 0);
