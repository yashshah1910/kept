/**
 * npm run verify -- <report.json> [--chain]
 *
 * Anyone holding a report and its raw evidence can check it without trusting Kept's code paths:
 *  1. recompute the report's sha256 (canonical JSON, excluding the hash and generation time);
 *  2. re-hash every raw CoinGecko response the report cites and compare with the recorded sha256;
 *  3. check every input to the score against those responses and the mandate file:
 *     - the mandate in the report is the one in config/mandates/<id>.yaml;
 *     - every sample is the ticker at its position in the cited response: same exchange and pair,
 *       same spread, ±2% depth and volume; a venue pinned to a pool also matches that pool in the
 *       same run's GeckoTerminal pools response;
 *     - every "Kept was sampling" slot is backed by a cited first-page tickers response;
 *     - every SOL/BTC price is the price in its cited /simple/price response;
 *     - excused slots are exactly the slots of the applied verdicts, and each verdict's
 *       investigation file is present, unchanged (sha256) and says what the report says;
 *     then re-score the period from those inputs and compare uptime and the payable amount;
 *  4. with --chain, decode the Squads vault transaction for the period on devnet: its memo carries
 *     this report's hash, and its one token transfer moves exactly the payable amount of the test
 *     USDC mint from the vault to the market maker.
 * What it cannot prove: that the raw responses came from CoinGecko (they are not signed). The on-chain
 * memo pins the report, and so the responses' hashes, at the time of the proposal.
 * Exit code 0 only if every check passes.
 */
import "../env.ts";
import { existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, resolve, relative } from "node:path";
import { gunzipSync } from "node:zlib";
import { DATA_DIR, ROOT } from "../env.ts";
import { canonical, hashReport, type Report } from "../report.ts";
import { fromMicro, outageSlots, scorePeriod } from "../sla/score.ts";
import { loadMandate } from "../sla/mandate.ts";
import { matchPools, normalizeTickers } from "../collector/normalize.ts";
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

// 3a. The mandate is the contract on file.
const mandateFile = join(ROOT, "config", "mandates", `${r.mandate.id}.yaml`);
if (existsSync(mandateFile)) {
  const same = canonical(loadMandate(r.mandate.id)) === canonical(r.mandate);
  ok(same, `mandate matches ${relative(process.cwd(), mandateFile)}`);
} else ok(false, `no mandate file ${relative(process.cwd(), mandateFile)} to compare with`);

// 3b. Every sample is what the raw CoinGecko response says, for the venue it is scored under.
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
const bare = (v: string) => v.replace(/#\d+$/, "");
const tickersOf = (url: string) => new RegExp(`/coins/${r.mandate.coin_id}/tickers`).test(url);
let checked = 0;
const bad: string[] = [];
const samplesByVenue = new Map<string, Sample[]>();
for (const v of r.score.venues) {
  const ob = r.mandate.venues.find((o) => o.venue === v.venue);
  for (const sl of v.slots) {
    const smp = sl.sample;
    if (!smp) continue;
    (samplesByVenue.get(v.venue) ?? samplesByVenue.set(v.venue, []).get(v.venue)!).push(smp);
    checked++;
    const where = `${v.venue} ${smp.sampled_at}`;
    const e = smp.fetch_id ? r.evidence?.[smp.fetch_id] : undefined;
    const j = e ? rawJson(smp.fetch_id!) : null;
    if (!e || !j || !smp.rank || !tickersOf(e.url)) { bad.push(`${where}: no cited tickers response or position`); continue; }
    const page = Number(/[?&]page=(\d+)/.exec(e.url)?.[1] ?? 1);
    const t = j.tickers?.[smp.rank - 1 - (page - 1) * 100];
    if (!t) { bad.push(`${where}: no ticker #${smp.rank} in fetch ${smp.fetch_id}`); continue; }
    const id = normalizeTickers(r.mandate.symbol, [t])[0];
    if (bare(id.venue) !== bare(v.venue)) { bad.push(`${where}: ticker #${smp.rank} is ${id.venue}, not this venue`); continue; }
    if (!same(smp.spread_pct, t.bid_ask_spread_percentage) || !same(smp.depth_up_usd, t.cost_to_move_up_usd) || !same(smp.depth_down_usd, t.cost_to_move_down_usd) || !same(smp.volume_usd, t.converted_volume?.usd) || !!smp.is_stale !== !!t.is_stale) {
      bad.push(`${where}: values differ from ticker #${smp.rank} of fetch ${smp.fetch_id}`);
      continue;
    }
    if (ob?.pool) {
      // The pin, by the collector's own rule (same DEX and quote, 24h volume within 1.5x), against the same run's pools response.
      const pe = smp.pool_fetch_id ? r.evidence?.[smp.pool_fetch_id] : undefined;
      const pj = pe && /\/pools/.test(pe.url) ? rawJson(smp.pool_fetch_id!) : null;
      if (!pj) { bad.push(`${where}: no cited pools response for the pinned pool`); continue; }
      const p = (pj.data ?? []).find((x: any) => (x.attributes?.address ?? x.id) === ob.pool);
      const row = p && { pool: ob.pool, dex: p.relationships?.dex?.data?.id ?? null, name: p.attributes?.name ?? null, volume_h24_usd: p.attributes?.volume_usd?.h24 == null ? null : Number(p.attributes.volume_usd.h24) };
      const matches = !!row && matchPools([id], [row]).get(id.venue) === ob.pool;
      // A pinned sample must match the pool; a sample marked "pool not identified" must not (else it hides a measured slot).
      if (smp.unidentified ? matches : smp.pool !== ob.pool || !matches)
        bad.push(`${where}: ${smp.unidentified ? "marked unidentified, but it matches" : "not shown to be"} pool ${ob.pool.slice(0, 8)}… in the cited pools response`);
    } else if (smp.unidentified) bad.push(`${where}: marked unidentified on a venue with no pinned pool`);
  }
}
for (const b of bad.slice(0, 3)) console.log(`       ${b}`);
ok(bad.length === 0 && checked > 0, `${checked - bad.length} of ${checked} samples are their venue's ticker in the cited raw CoinGecko response${r.mandate.venues.some((o) => o.pool) ? " (pinned pools re-matched)" : ""}`);

// 3c. The other inputs: sampling slots, SOL/BTC prices, excused slots.
if (r.context) {
  const step = r.mandate.sample_interval_min * 60_000;
  const backed = new Set(Object.values(r.evidence ?? {}).filter((e) => tickersOf(e.url) && !/[?&]page=([2-9]|\d\d)/.test(e.url) && rawJson(e.fetch_id)).map((e) => Math.floor(Date.parse(e.fetched_at) / step) * step));
  const unbacked = r.context.monitor_slots.filter((x) => !backed.has(Date.parse(x)));
  // And the other way: a cited first-page response inside the period is a sampling slot (dropping one would hide an absent venue).
  const claimed = new Set(r.context.monitor_slots.map((x) => Date.parse(x)));
  const pStart = Date.parse(r.period.start), pEnd = Date.parse(r.period.end);
  // Only responses that hold the token's whole ticker list (under 100 tickers) are decisive here.
  const whole = new Set(Object.values(r.evidence ?? {}).filter((e) => tickersOf(e.url) && !/[?&]page=([2-9]|\d\d)/.test(e.url) && (rawJson(e.fetch_id)?.tickers?.length ?? 100) < 100).map((e) => Math.floor(Date.parse(e.fetched_at) / step) * step));
  const dropped = [...whole].filter((t) => t >= pStart && t < pEnd && !claimed.has(t));
  ok(unbacked.length === 0 && dropped.length === 0, `${r.context.monitor_slots.length - unbacked.length} of ${r.context.monitor_slots.length} sampling slots are backed by a cited tickers response${dropped.length ? `, and ${dropped.length} cited responses are missing from them` : ", and none is left out"}`);

  const wrongPrice = r.context.prices.filter(([coin, , usd, fid]) => !fid || !r.evidence?.[fid] || !same(rawJson(fid)?.[coin]?.usd, usd)).length;
  ok(wrongPrice === 0, `${r.context.prices.length - wrongPrice} of ${r.context.prices.length} SOL/BTC prices match their cited /simple/price response`);

  const want = new Map<string, Set<string>>();
  let verdictBad = 0;
  for (const v of r.verdicts ?? []) {
    const f = resolve(BASE, v.file);
    const body = existsSync(f) ? readFileSync(f) : null;
    const inv = body ? JSON.parse(body.toString("utf8")) : null;
    const good = !!inv && (!v.sha256 || createHash("sha256").update(body!).digest("hex") === v.sha256) && inv.finding?.classification === v.classification && inv.incident?.start === v.start && inv.incident?.end === v.end && inv.incident?.venue === v.venue;
    if (!good) { verdictBad++; console.log(`       verdict ${v.venue} ${v.start}: investigation file missing, changed, or saying something else`); }
    if (v.applied) {
      if (v.classification !== "excused" || !good) verdictBad++;
      const set = want.get(v.venue) ?? new Set<string>();
      for (const x of outageSlots({ venue: v.venue, start: v.start, end: v.end } as any, r.mandate.sample_interval_min)) set.add(x);
      want.set(v.venue, set);
    }
  }
  const key = (m: Map<string, Set<string>> | Record<string, string[]>) => canonical(Object.fromEntries([...(m instanceof Map ? m : new Map(Object.entries(m).map(([k, xs]) => [k, new Set(xs)])))].filter(([, xs]) => xs.size).map(([k, xs]) => [k, [...xs].sort()])));
  ok(verdictBad === 0 && key(want) === key(r.context.excused_slots), `excused slots are exactly those of the ${(r.verdicts ?? []).filter((v) => v.applied).length} applied verdict(s), each backed by its investigation file`);
}

// 3d. Re-score from those inputs.
if (r.context) {
  const excused = new Map(Object.entries(r.context.excused_slots).map(([v, xs]) => [v, new Set(xs)]));
  const up = new Set(r.context.monitor_slots.map((x) => Date.parse(x)));
  const re = scorePeriod(r.mandate, samplesByVenue, Date.parse(r.period.start), Date.parse(r.period.end), contextFromPrices(r.context.prices), excused, up);
  const nExc = [...excused.values()].reduce((a, x) => a + x.size, 0);
  ok(re.uptime === r.score.uptime, `re-scored blended uptime ${re.uptime === null ? "n/a" : (re.uptime * 100).toFixed(3) + "%"} matches the report${nExc ? ` (${nExc} slots excused by the corroborated verdicts listed in the report)` : ""}`);
  ok(re.payout.payable_micro === BigInt(r.score.payout.payable_micro as unknown as string), `re-scored payable ${fromMicro(re.payout.payable_micro).toFixed(6)} USDC matches the report`);
} else ok(false, "report has no scoring context (made by an older version): cannot re-score");

// 4. On-chain: the vault transaction's memo and the transfer it would make.
if (args.includes("--chain")) {
  const { findPeriodOnChain, loadState, vaultTxOf } = await import("../settle/squads.ts");
  const periodId = `${r.mandate.id}:${r.period.start}/${r.period.end}`;
  const s = loadState(BASE);
  const ledgerFile = join(BASE, "settlements", `${r.mandate.id}.json`);
  const entry = existsSync(ledgerFile) ? JSON.parse(readFileSync(ledgerFile, "utf8"))[periodId] : undefined;
  if (!s) ok(false, `no squads-devnet.json in ${BASE}: cannot check the chain`);
  else {
    const idx = entry?.transactionIndex || (await findPeriodOnChain(s, periodId));
    const tx = idx ? await vaultTxOf(s, BigInt(idx)) : null;
    if (!tx) ok(false, `no vault transaction on devnet for ${periodId}`);
    else {
      const pay = BigInt(p.payable_micro as unknown as string);
      ok(!!tx.memo && tx.memo.includes(`sha256=${r.sha256}`), `vault transaction #${idx} memo carries this report's sha256`);
      const t = tx.transfers[0];
      ok(tx.transfers.length === 1 && tx.other === 0, `vault transaction #${idx} holds one token transfer and the memo, nothing else`);
      ok(!!t && t.amount === pay && t.decimals === 6, `it transfers ${t ? fromMicro(t.amount).toFixed(6) : "nothing"} USDC, the report's payable amount`);
      ok(!!t && t.mint === s.usdcMint && t.source === s.vaultAta && t.destination === s.payeeAta && t.authority === s.vault, `from the multisig vault to the market maker's account, in the test-USDC mint`);
    }
  }
}

console.log(failed ? `\n${failed} check(s) failed.` : "\nAll checks passed.");
process.exit(failed ? 1 : 0);
