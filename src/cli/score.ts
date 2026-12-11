/** npm run score -- <mandate-id> [--from ISO] [--to ISO] [--save] */
import { loadMandate } from "../sla/mandate.ts";
import { buildReport, defaultPeriod, saveReport, summarize } from "../report.ts";

const args = process.argv.slice(2);
const id = args.find((a) => !a.startsWith("--") && !/^\d{4}-/.test(a)) ?? "kmno-illustrative";
const opt = (k: string) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
const m = loadMandate(id);
const def = defaultPeriod(m, { closedSlots: true });
const start = opt("--from") ? Date.parse(opt("--from")!) : def.start;
const end = opt("--to") ? Math.min(Date.parse(opt("--to")!), def.end) : def.end;
const r = buildReport(loadMandate(id, start), start, end); // the terms in force for the window
console.log(summarize(r));
if (args.includes("--save")) console.log(`\nSaved ${saveReport(r)}  sha256 ${r.sha256}`);
