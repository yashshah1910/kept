/**
 * npm run investigate -- <mandate-id> [--period YYYY-MM-DD] [--max N] [--force] [--venue V]
 * Scores the current settlement period so far (or the closed one given), finds breach runs at least
 * incident_min_minutes long, and has Claude investigate each one not investigated yet. Incidents are
 * cut at period boundaries, as the agent and settlement see them, so each verdict settles its period.
 */
import { loadMandate } from "../sla/mandate.ts";
import { buildReport, closedPeriods, currentPeriod } from "../report.ts";
import { investigate, loadInvestigation, investigationPath } from "../agent/investigate.ts";

const args = process.argv.slice(2);
const id = args.find((a) => !a.startsWith("--") && !/^\d+$/.test(a)) ?? "kmno-illustrative";
const opt = (k: string) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
const max = Number(opt("--max") ?? 3);
const m0 = loadMandate(id);
const day = opt("--period");
const period = day ? closedPeriods(m0, 366).find((p) => p.start === Date.parse(`${day}T00:00:00Z`)) : currentPeriod(m0);
if (!period) { console.error(`--period ${day}: not a closed settlement period of ${m0.id} with data`); process.exit(2); }
const { start, end } = period;
const m = loadMandate(id, start); // the terms in force for this period
if (opt("--min-minutes")) m.incident_min_minutes = Number(opt("--min-minutes"));
const report = buildReport(m, start, end);
let incidents = report.incidents;
if (opt("--venue")) incidents = incidents.filter((i) => i.venue === opt("--venue"));
incidents.sort((a, b) => b.minutes - a.minutes);
console.log(`${incidents.length} incident(s) of at least ${m.incident_min_minutes} min in ${m.id}`);

let done = 0;
for (const inc of incidents) {
  if (done >= max) break;
  const prev = loadInvestigation(m, inc);
  if (prev && !args.includes("--force") && !prev.error && prev.incident.end === inc.end) {
    console.log(`- ${inc.venue} ${inc.start} (${inc.minutes} min): already ${prev.finding?.classification}, skipping`);
    continue;
  }
  if (prev && !prev.error && prev.incident.end !== inc.end) console.log(`  (the incident ran on past ${prev.incident.end}; re-investigating the whole run)`);
  console.log(`- ${inc.venue} ${inc.start} (${inc.minutes} min): investigating…`);
  const inv = await investigate(m, inc);
  done++;
  if (inv.error) console.log(`  ERROR ${inv.error}`);
  else {
    console.log(`  ${inv.finding!.classification.toUpperCase()} (${inv.finding!.confidence}): ${inv.rendered_headline}`);
    console.log(`  tools: ${inv.trace.map((t) => t.tool).join(" → ")}`);
    console.log(`  tokens in/out ${inv.usage.input_tokens}/${inv.usage.output_tokens}, cache read ${inv.usage.cache_read_input_tokens}`);
    console.log("\n" + inv.rendered_notice!.split("\n").map((l) => "  " + l).join("\n") + "\n");
  }
  console.log(`  saved ${investigationPath(m, inc)}`);
}
