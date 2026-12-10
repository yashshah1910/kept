/**
 * npm run verify -- <report.json> [--chain]
 *
 * Anyone holding a report and its raw evidence can check it without trusting Kept:
 *  1. recompute the report's sha256 (canonical JSON, excluding the hash and generation time);
 *  2. re-hash every raw CoinGecko response the report cites and compare with the recorded sha256;
 *  3. check that every sample in the report is the ticker at its position in the cited raw response
 *     (spread, ±2% depth both sides, volume), then re-score the period from those samples, the SOL/BTC
 *     prices and collector slots the report carries, and the verdict-excused slots it lists, and compare
 *     uptime and the payable amount;
 *  4. with --chain, read the Squads vault transaction for that period on devnet and check that its
 *     memo carries this report's hash and amount.
 * Exit code 0 only if every check passes.
 */
import "../env.ts";
import { existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, resolve, relative } from "node:path";
import { gunzipSync } from "node:zlib";
import { DATA_DIR } from "../env.ts";
import { hashReport, type Report } from "../report.ts";
import { fromMicro, scorePeriod } from "../sla/score.ts";
import { contextFromPrices } from "../sla/load.ts";
import type { Sample } from "../sla/types.ts";

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith("--"));
if (!file) {
  console.error("usage: npm run verify -- <report.json> [--chain]");
  process.exit(2);
}
const raw = readFileSync(file, "utf8");
// Raw evidence lives next to the report's data folder (<data>/reports/<mandate>/<file>), e.g. demo-data/.
const BASE = (() => {
  const d = resolve(dirname(file), "..", "..");
  return existsSync(join(d, "raw")) ? d : DATA_DIR;
})();
const r = JSON.parse(raw) as Report;
let failed = 0;
const ok = (cond: boolean, msg: string) => {
  console.log(`${cond ? "  ok  " : "  FAIL"} ${msg}`);
  if (!cond) failed++;
};

console.log(`Report ${r.mandate?.id} ${r.period?.start} → ${r.period?.end}`);

// 1. Report hash.
const recomputed = hashReport(JSON.parse(raw, (_k, v) => v));
ok(recomputed === r.sha256, `report sha256 ${r.sha256 ?? "(missing)"}${recomputed === r.sha256 ? "" : ` (recomputed ${recomputed})`}`);

// 2. Raw evidence.
const ev = Object.values(r.evidence ?? {});
let evOk = 0, evMissing = 0;
for (const e of ev) {
  const abs = resolve(BASE, e.raw_path);
  if (relative(BASE, abs).startsWith("..") || !existsSync(abs)) { evMissing++; continue; }
  const h = createHash("sha256").update(gunzipSync(readFileSync(abs)).toString("utf8")).digest("hex");
  if (h === e.sha256) evOk++;
  else ok(false, `raw response ${e.raw_path} does not match its recorded sha256`);
}
ok(evOk + evMissing === ev.length, `${evOk} of ${ev.length} cited CoinGecko responses re-hash to their recorded sha256`);
if (evMissing) ok(false, `${evMissing} cited raw responses are missing from ${BASE}`);

// 3. Payable arithmetic inside the report.
const p = r.score.payout;
const retainer = BigInt(Math.round(p.retainer_usdc * 1e6));
const expected = (retainer * BigInt(Math.floor(p.fraction * 1_000_000))) / 1_000_000n;
ok(BigInt(p.payable_micro as unknown as string) === expected, `payable ${fromMicro(BigInt(p.payable_micro as unknown as string)).toFixed(6)} USDC = floor(retainer × ${(p.fraction * 100).toFixed(4)}%)`);

// 3a. Every sample is what the raw CoinGecko response says.
const rawCache = new Map<number, any>();
const rawJson = (fid: number) => {
  if (rawCache.has(fid)) return rawCache.get(fid);
  const e = r.evidence?.[fid];
  const abs = e ? resolve(BASE, e.raw_path) : "";
  const j = e && existsSync(abs) ? JSON.parse(gunzipSync(readFileSync(abs)).toString("utf8")) : null;
  rawCache.set(fid, j);
  return j;
};
const same = (a: number | null | undefined, b: number | null | undefined) => (a ?? null) === (b ?? null) || (a != null && b != null && Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(b)));
let checked = 0, mismatched = 0, unplaced = 0;
const samplesByVenue = new Map<string, Sample[]>();
for (const v of r.score.venues)
  for (const sl of v.slots) {
    const smp = sl.sample;
    if (!smp) continue;
    (samplesByVenue.get(v.venue) ?? samplesByVenue.set(v.venue, []).get(v.venue)!).push(smp);
    const j = smp.fetch_id ? rawJson(smp.fetch_id) : null;
    if (!j || !smp.rank) { unplaced++; continue; }
    const page = Number(/tickers_p(\d+)/.exec(r.evidence[smp.fetch_id!].url)?.[1] ?? /[?&]page=(\d+)/.exec(r.evidence[smp.fetch_id!].url)?.[1] ?? 1);
    const t = j.tickers?.[smp.rank - 1 - (page - 1) * 100];
    checked++;
    if (!t || !same(smp.spread_pct, t.bid_ask_spread_percentage) || !same(smp.depth_up_usd, t.cost_to_move_up_usd) || !same(smp.depth_down_usd, t.cost_to_move_down_usd) || !same(smp.volume_usd, t.converted_volume?.usd)) {
      mismatched++;
      if (mismatched <= 3) console.log(`       sample ${v.venue} ${smp.sampled_at} does not match ticker #${smp.rank} of fetch ${smp.fetch_id}`);
    }
  }
ok(mismatched === 0 && checked > 0, `${checked - mismatched} of ${checked} samples match their ticker in the raw CoinGecko response${unplaced ? ` (${unplaced} older samples carry no position and were not placed)` : ""}`);

// 3b. Re-score from those samples.
if (r.context) {
  const excused = new Map(Object.entries(r.context.excused_slots).map(([v, xs]) => [v, new Set(xs)]));
  const up = new Set(r.context.monitor_slots.map((x) => Date.parse(x)));
  const re = scorePeriod(r.mandate, samplesByVenue, Date.parse(r.period.start), Date.parse(r.period.end), contextFromPrices(r.context.prices), excused, up);
  const nExc = [...excused.values()].reduce((a, x) => a + x.size, 0);
  ok(re.uptime === r.score.uptime, `re-scored blended uptime ${re.uptime === null ? "n/a" : (re.uptime * 100).toFixed(3) + "%"} matches the report${nExc ? ` (${nExc} slots excused by the corroborated verdicts listed in the report)` : ""}`);
  ok(re.payout.payable_micro === BigInt(r.score.payout.payable_micro as unknown as string), `re-scored payable ${fromMicro(re.payout.payable_micro).toFixed(6)} USDC matches the report`);
} else ok(false, "report has no scoring context (made by an older version): cannot re-score");

// 4. On-chain memo.
if (args.includes("--chain")) {
  const { readLedger } = await import("../settle/plan.ts");
  const { findPeriodOnChain, loadState, memoOf } = await import("../settle/squads.ts");
  const periodId = `${r.mandate.id}:${r.period.start}/${r.period.end}`;
  const s = loadState();
  const entry = readLedger(r.mandate)[periodId];
  if (!s) ok(false, "no Squads state: cannot check the chain");
  else {
    const idx = entry?.transactionIndex || (await findPeriodOnChain(s, periodId));
    if (!idx) ok(false, `no vault transaction on devnet for ${periodId}`);
    else {
      const memo = await memoOf(s, BigInt(idx));
      ok(!!memo && memo.includes(`sha256=${r.sha256}`), `vault transaction #${idx} memo carries this report's sha256`);
      ok(!!memo && memo.includes(`pay=${fromMicro(BigInt(p.payable_micro as unknown as string)).toFixed(6)}`), `vault transaction #${idx} pays the report's amount`);
    }
  }
}

console.log(failed ? `\n${failed} check(s) failed.` : "\nAll checks passed.");
process.exit(failed ? 1 : 0);
