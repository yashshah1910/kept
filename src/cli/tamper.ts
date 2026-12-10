/**
 * npm run tamper -- <report.json>
 *
 * Shows that `verify` catches a forger who edits a report AND recomputes its score and hash. Each
 * forgery below raises (or tries to raise) the market maker's pay, then re-scores the period and
 * re-hashes the report so check 1 passes; `verify` must still fail on the inputs.
 * Forged copies go to a temp folder; the original report is not touched.
 * Exit code 0 only if every forgery is caught.
 */
import "../env.ts";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, symlinkSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { hashReport, type Report } from "../report.ts";
import { fromMicro, scorePeriod } from "../sla/score.ts";
import { contextFromPrices } from "../sla/load.ts";
import type { Sample } from "../sla/types.ts";

const file = process.argv[2];
if (!file) {
  console.error("usage: npm run tamper -- <report.json>");
  process.exit(2);
}
const original = readFileSync(file, "utf8");
const base = resolve(dirname(file), "..", "..");

/** The venues to flatter: those with the most breaches. */
const worst = (r: Report) => r.score.venues.filter((v) => v.counts.breach > 0).map((v) => v.venue);

const FORGERIES: Record<string, { what: string; apply: (r: Report) => void }> = {
  swap: {
    what: "point breaching venues' samples at a healthy venue's ticker in the same response",
    apply: (r) => {
      const donor = r.score.venues.find((v) => v.counts.breach === 0 && v.slots.some((s) => s.sample));
      const by = new Map(donor?.slots.filter((s) => s.sample).map((s) => [s.sample!.fetch_id, s.sample!]) ?? []);
      for (const v of r.score.venues) if (worst(r).includes(v.venue)) for (const s of v.slots) {
        const d = s.sample && by.get(s.sample.fetch_id);
        if (d) Object.assign(s.sample!, { rank: d.rank, spread_pct: d.spread_pct, depth_up_usd: d.depth_up_usd, depth_down_usd: d.depth_down_usd, volume_usd: d.volume_usd });
      }
    },
  },
  unplaced: {
    what: "drop the samples' positions in the raw response and improve their numbers",
    apply: (r) => {
      for (const v of r.score.venues) if (worst(r).includes(v.venue)) for (const s of v.slots) if (s.sample) {
        delete s.sample.rank;
        Object.assign(s.sample, { spread_pct: 0.1, depth_up_usd: 1e6, depth_down_usd: 1e6 });
      }
    },
  },
  mandate: {
    what: "loosen the thresholds in the report's copy of the mandate",
    apply: (r) => { for (const o of r.mandate.venues) if (worst(r).includes(o.venue)) Object.assign(o, { max_spread_bps: 10_000, min_depth_2pct_usd: 1 }); },
  },
  excuse: {
    what: "excuse every slot of the breaching venues with no verdict behind it",
    apply: (r) => { for (const v of r.score.venues) if (worst(r).includes(v.venue)) r.context!.excused_slots[v.venue] = v.slots.map((s) => s.slot); },
  },
  sampling: {
    what: "erase the record that Kept was sampling (turns 'venue absent' breaches into no-data)",
    apply: (r) => { r.context!.monitor_slots = []; },
  },
  unidentify: {
    what: "mark a pinned pool's samples as 'pool not identified' so they stop counting",
    apply: (r) => {
      const pinned = new Set(r.mandate.venues.filter((o) => o.pool).map((o) => o.venue));
      for (const v of r.score.venues) if (pinned.has(v.venue)) for (const s of v.slots) if (s.sample) s.sample.unidentified = true;
    },
  },
  prices: {
    what: "inflate SOL/BTC moves so the market-move excuse kicks in",
    apply: (r) => { r.context!.prices = r.context!.prices.map((p, i) => (i % 2 ? [p[0], p[1], p[2] * 1.2, p[3]] : p)); },
  },
};

// Forged copies live in a temp tree that links to the real raw evidence and investigations, as verify expects.
const tmp = mkdtempSync(join(tmpdir(), "kept-tamper-"));
for (const d of ["raw", "investigations", "settlements"]) if (existsSync(join(base, d))) symlinkSync(join(base, d), join(tmp, d));
const dir = join(tmp, "reports", "forged");
mkdirSync(dir, { recursive: true });

// Control: the untouched report must pass in this same setup, or "caught" below would mean nothing.
const verifyIn = (path: string) => execFileSync(process.execPath, ["--no-warnings", "--import", "tsx", join(import.meta.dirname, "verify.ts"), path], { stdio: "pipe" });
writeFileSync(join(dir, basename(file)), original);
try {
  verifyIn(join(dir, basename(file)));
} catch (e: any) {
  console.error(`The untouched report does not pass verify, so this demo would prove nothing:\n${e.stdout}`);
  rmSync(tmp, { recursive: true, force: true });
  process.exit(2);
}
const before = JSON.parse(original) as Report;
console.log(`Original: ${fromMicro(BigInt(before.score.payout.payable_micro as unknown as string)).toFixed(2)} USDC payable; verify passes it.\n`);
let missed = 0;
for (const [name, f] of Object.entries(FORGERIES)) {
  const r = JSON.parse(original) as Report;
  if (!r.context) { console.error("report has no scoring context; make a fresh one with npm run settle"); process.exit(2); }
  f.apply(r);
  const samples = new Map<string, Sample[]>();
  for (const v of r.score.venues) samples.set(v.venue, v.slots.flatMap((s) => (s.sample ? [s.sample] : [])));
  const excused = new Map(Object.entries(r.context.excused_slots).map(([k, xs]) => [k, new Set(xs)]));
  r.score = scorePeriod(r.mandate, samples, Date.parse(r.period.start), Date.parse(r.period.end), contextFromPrices(r.context.prices), excused, new Set(r.context.monitor_slots.map((x) => Date.parse(x))));
  r.sha256 = hashReport(JSON.parse(JSON.stringify(r, (_k, v) => (typeof v === "bigint" ? v.toString() : v))));
  const out = join(dir, `${name}-${basename(file)}`);
  writeFileSync(out, JSON.stringify(r, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
  let caught: string;
  try {
    verifyIn(out);
    caught = "";
    missed++;
  } catch (e: any) {
    caught = String(e.stdout ?? "").split("\n").find((l) => l.includes("FAIL"))?.replace(/^\s*FAIL\s*/, "") ?? "failed";
  }
  console.log(`${caught ? "caught" : "MISSED"}  ${name.padEnd(9)} ${f.what}\n         forged pay ${fromMicro(r.score.payout.payable_micro).toFixed(2)} USDC; ${caught ? `verify: ${caught}` : "verify passed it"}\n`);
}
rmSync(tmp, { recursive: true, force: true });
console.log(missed ? `${missed} forgery(ies) got past verify.` : "Every forgery was caught.");
process.exit(missed ? 1 : 0);
