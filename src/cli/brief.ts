/**
 * npm run brief -- <mandate-id> --period YYYY-MM-DD
 * For a closed settlement period the agent held, has Claude draft the decision brief a person reads before
 * clearing it: per guardrail, override or keep holding; optionally a change of terms from the next period;
 * optionally a note to the market maker. Saved to data/briefs/<id>/<date>.json. Nothing is settled.
 */
import { loadMandate } from "../sla/mandate.ts";
import { closedPeriods } from "../report.ts";
import { planSettlement } from "../settle/plan.ts";
import { briefMarkdown, draftBrief } from "../agent/brief.ts";

const args = process.argv.slice(2);
const opt = (k: string) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
const id = args.find((a) => !a.startsWith("--") && a !== opt("--period")) ?? "kmno-illustrative";
const day = opt("--period");
const m0 = loadMandate(id);
const period = day ? closedPeriods(m0, 366).find((p) => p.start === Date.parse(`${day}T00:00:00Z`)) : closedPeriods(m0, 366).at(-1);
if (!period) { console.error(`${day ? `--period ${day}` : "no closed period"}: not a closed settlement period of ${id} with data`); process.exit(2); }
const m = loadMandate(id, period.start); // the terms the period was scored under
const plan = planSettlement(m, period.start, period.end);
if (!plan.guardrails.length) { console.log(`${plan.periodId} is not held: the agent can propose it without a person. No brief needed.`); process.exit(0); }
console.log(`${plan.periodId} is held by ${plan.guardrails.map((g) => g.flag).join(", ")}. Drafting the decision brief…\n`);
const b = await draftBrief(m, plan.final, plan.guardrails);
console.log(briefMarkdown(b));
console.log(`\n(${b.model}; tools: ${b.trace.map((t) => t.tool).join(" → ")}; ${b.usage.requests} request(s), tokens in/out ${b.usage.input_tokens}/${b.usage.output_tokens}; report ${b.report_sha256.slice(0, 16)}…)`);
process.exit(b.error ? 1 : 0);
