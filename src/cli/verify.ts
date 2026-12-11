/**
 * npm run verify -- <report.json> [--chain]
 * npm run verify -- --period YYYY-MM-DD [--mandate <id>] [--data demo-data] [--chain]
 *
 * Anyone holding a report and its raw evidence can check it without trusting Kept's code paths:
 *  1. recompute the report's sha256 (canonical JSON, excluding the hash and generation time);
 *  2. re-hash every raw CoinGecko response the report cites and compare with the recorded sha256;
 *  3. check every input to the score against those responses and the mandate file:
 *     - the mandate in the report is the one in force for its period (config/mandates/<id>.yaml, or
 *       config/mandates/history/<id>.until-YYYY-MM-DD.yaml for a period before a change of terms);
 *     - every sample is the ticker at its position in the cited response: same exchange and pair,
 *       same spread, ±2% depth and volume; a venue pinned to a pool also matches that pool in the
 *       same run's GeckoTerminal pools response;
 *     - every "Kept was sampling" slot is backed by a cited first-page tickers response;
 *     - every SOL/BTC price is the price in its cited /simple/price response;
 *     - excused slots are exactly the slots of the applied verdicts, and each verdict's
 *       investigation file is present, unchanged (sha256) and says what the report says;
 *     then re-score the period from those inputs and compare uptime and the payable amount;
 *  4. with --chain, check the evidence chain against the heads the agent published on devnet (every run
 *     behind the report anchored within an hour of collection), and decode the Squads vault
 *     transaction for the period on devnet: its memo carries
 *     this report's hash, and its one token transfer moves exactly the payable amount of the test
 *     USDC mint from the vault to the market maker.
 * What it cannot prove: that the raw responses came from CoinGecko (they are not signed). Published
 * chain heads prove the responses existed within an hour of collection; the payment memo pins the
 * report at the time of the proposal.
 * Exit code 0 only if every check passes.
 */
import "../env.ts";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, resolve, relative } from "node:path";
import { gunzipSync } from "node:zlib";
import { DATA_DIR, ROOT } from "../env.ts";
import { canonical, hashReport, type Report } from "../report.ts";
import { fromMicro, incidentsFrom, outageSlots, scorePeriod } from "../sla/score.ts";
import { loadMandate, mandateVersions } from "../sla/mandate.ts";
import { balanceOf, scoreInventory, transfersOf, type InventoryScore, type TransferRow } from "../sla/inventory.ts";
import { matchPools, normalizeTickers } from "../collector/normalize.ts";
import { BASELINE_HOURS, decide, exchangeOf, windowsFromResponses, type TickersResponse } from "../settle/corroborate.ts";
import { contextFromPrices } from "../sla/load.ts";
import { chainProblems, fileTime, readAnchors } from "../anchor.ts";
import { reclassShift, requiredApprovals, unresolvedIn } from "../settle/plan.ts";
import type { Sample } from "../sla/types.ts";

const args = process.argv.slice(2);
const flag = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const valued = new Set(["--period", "--mandate", "--data"].flatMap((f) => (flag(f) ? [flag(f)!] : [])));
const file = args.find((a) => !a.startsWith("--") && !valued.has(a)) ?? (flag("--period") ? reportForPeriod(flag("--period")!) : undefined);
if (!file) {
  console.error("usage: npm run verify -- <report.json> [--chain]\n       npm run verify -- --period YYYY-MM-DD [--mandate <id>] [--data demo-data] [--chain]");
  process.exit(2);
}

/**
 * The report for one settlement period: the one whose hash the settlement ledger recorded (the report a
 * proposal's memo carries), else the latest generated. Re-planning a period makes a new report, because
 * each one is content-addressed; this picks the one that counts.
 */
function reportForPeriod(day: string): string {
  const data = resolve(flag("--data") ?? DATA_DIR);
  const rdir = join(data, "reports");
  const ids = existsSync(rdir) ? readdirSync(rdir) : [];
  const id = flag("--mandate") ?? (ids.length === 1 ? ids[0] : undefined);
  if (!id) { console.error(`--period needs --mandate <id> (reports exist for: ${ids.join(", ") || "none"})`); process.exit(2); }
  const start = Date.parse(`${day}T00:00:00Z`);
  if (Number.isNaN(start)) { console.error(`--period ${day}: expected YYYY-MM-DD`); process.exit(2); }
  const end = start + (loadMandate(id, start).settlement_period_hours ?? 24) * 3600_000;
  const stamp = (t: number) => new Date(t).toISOString().replace(/[:.]/g, "");
  const prefix = `${stamp(start)}_${stamp(end)}_`;
  const dir = join(rdir, id);
  const candidates = (existsSync(dir) ? readdirSync(dir) : []).filter((f) => f.startsWith(prefix) && f.endsWith(".json")).map((f) => join(dir, f));
  if (!candidates.length) { console.error(`no report for ${id} ${day} under ${dir}`); process.exit(2); }
  const ledgerFile = join(data, "settlements", `${id}.json`);
  const ledger = existsSync(ledgerFile) ? JSON.parse(readFileSync(ledgerFile, "utf8")) : {};
  const entry = ledger[`${id}:${new Date(start).toISOString()}/${new Date(end).toISOString()}`];
  const proposed = entry && candidates.find((f) => f.includes(`_${String(entry.reportSha256).slice(0, 16)}.json`));
  const latest = candidates.map((f) => ({ f, at: Date.parse(JSON.parse(readFileSync(f, "utf8")).generated_at ?? 0) })).sort((a, b) => b.at - a.at)[0].f;
  const pick = proposed ?? latest;
  console.log(`--period ${day}: ${relative(process.cwd(), pick)} (${proposed ? `the report proposal #${entry.transactionIndex} carries` : `the latest of ${candidates.length} report(s) for the period; none has been proposed`})`);
  return pick;
}
const raw = readFileSync(file, "utf8");
// Raw evidence lives next to the report's data folder (<data>/reports/<mandate>/<file>), e.g. demo-data/.
const BASE = (() => {
  const d = resolve(dirname(file), "..", "..");
  return existsSync(join(d, "raw")) ? d : DATA_DIR;
})();
const r = JSON.parse(raw) as Report;
let failed = 0;
// A settlement report that trips a guardrail with no human override is not a forgery: it is a period the
// agent correctly refused to pay. It verifies, but is NOT PAYABLE (exit 3), and must have no payment on chain.
let notPayable: string[] | null = null;
const ok = (cond: boolean, msg: string) => {
  // A failed check says what should have been true, so a failure never reads like a pass.
  console.log(cond ? `  ok   ${msg}` : `  FAIL should hold, but does not: ${msg}`);
  if (!cond) failed++;
};

console.log(`Report ${r.mandate?.id} ${r.period?.start} → ${r.period?.end}`);
if ((r.version ?? 1) < 2) console.log("       (format version 1: made before every input was cited, so some checks below will fail)");

// 0. A payable report covers exactly one settlement period, aligned to UTC midnight. Any other window is a
// preview (npm run settle -- --from/--to): fine to check, never payable, and --chain rejects it.
const periodLen = (r.mandate?.settlement_period_hours ?? 24) * 3600_000;
const pStart = Date.parse(r.period?.start), pEnd = Date.parse(r.period?.end);
const isSettlementPeriod = pStart % periodLen === 0 && pEnd - pStart === periodLen;
if (!isSettlementPeriod) console.log(`       PREVIEW: ${r.period?.start} → ${r.period?.end} is not one whole ${periodLen / 3600_000} h settlement period. It can be checked but never paid; verify --chain rejects it.`);
if (args.includes("--chain")) ok(isSettlementPeriod, `the report covers exactly one ${periodLen / 3600_000} h settlement period, aligned to UTC midnight`);

// 1. Report hash.
const recomputed = hashReport(JSON.parse(raw, (_k, v) => v));
ok(recomputed === r.sha256, `report sha256 ${r.sha256 ?? "(missing)"}${recomputed === r.sha256 ? "" : ` (recomputed ${recomputed})`}`);

// 2. Raw evidence.
const ev = Object.values(r.evidence ?? {});
let evOk = 0, evMissing = 0, evWithheld = 0;
for (const e of ev) {
  const abs = resolve(BASE, e.raw_path);
  // Transfers responses list other people's wallets, so a published copy leaves them out; their hashes
  // stay bound by the evidence chain (checked in 2c), and the transfer alerts are then not re-derived.
  if (/-wallet_transfers\.json\.gz$/.test(e.raw_path) && !existsSync(abs)) { evWithheld++; continue; }
  if (relative(BASE, abs).startsWith("..") || !existsSync(abs)) { evMissing++; continue; }
  const h = createHash("sha256").update(gunzipSync(readFileSync(abs)).toString("utf8")).digest("hex");
  if (h === e.sha256) evOk++;
  else ok(false, `raw response ${e.raw_path} does not match its recorded sha256`);
}
ok(evOk + evMissing + evWithheld === ev.length, `${evOk} of ${ev.length} cited CoinGecko responses re-hash to their recorded sha256${evWithheld ? ` (${evWithheld} wallet-transfers responses withheld from this folder for privacy)` : ""}`);
if (evMissing) ok(false, `${evMissing} cited raw responses are missing from ${BASE}`);

// 2b. An evidence entry's url and time are claims; the file's own path (written by the collector as
// raw/<day>/<coin>/<HHMMSS>-<kind>.json.gz) must agree with them, and no file may be cited twice.
const mislabelled: string[] = [];
const paths = new Set<string>();
for (const e of ev) {
  const m = /^raw\/(\d{4}-\d{2}-\d{2})\/([^/]+)\/(\d\d)(\d\d)(\d\d)-([a-z_0-9]+)\.json\.gz$/.exec(e.raw_path);
  const why = !m
    ? "unexpected file name"
    : paths.has(e.raw_path)
      ? "cited twice"
      : e.fetched_at.slice(0, 19) !== `${m[1]}T${m[3]}:${m[4]}:${m[5]}`
        ? `time ${e.fetched_at} is not the file's ${m[3]}:${m[4]}:${m[5]}`
        : /^tickers_p(\d+)$/.test(m[6])
          ? !new RegExp(`/coins/${m[2]}/tickers([?]|$)`).test(e.url) || Number(/[?&]page=(\d+)/.exec(e.url)?.[1] ?? 1) !== Number(m[6].slice(9))
            ? "url is not this file's coin and page"
            : ""
          : m[6] === "simple_price"
            ? m[2] !== "_" || !/\/simple\/price/.test(e.url) ? "url is not a /simple/price call" : ""
            : m[6] === "pools"
              ? !/\/pools/.test(e.url) ? "url is not a pools call" : ""
              : "";
  paths.add(e.raw_path);
  if (why) { mislabelled.push(`${e.raw_path}: ${why}`); continue; }
  // The content must belong where the name puts it: every ticker is this coin's, and CoinGecko's latest
  // last_fetch_at sits just before the file's time (a copy saved under another coin or time fails here).
  if (m && /^tickers_p\d+$/.test(m[6])) {
    const abs = resolve(BASE, e.raw_path);
    const j = existsSync(abs) ? JSON.parse(gunzipSync(readFileSync(abs)).toString("utf8")) : null;
    const ts: any[] = j?.tickers ?? [];
    const fileT = Date.parse(`${m[1]}T${m[3]}:${m[4]}:${m[5]}Z`);
    const latest = Math.max(...ts.map((t) => Date.parse(t.last_fetch_at ?? "")).filter(Number.isFinite));
    if (ts.some((t) => t.coin_id !== m[2] && t.target_coin_id !== m[2])) mislabelled.push(`${e.raw_path}: holds another coin's tickers`);
    else if (ts.length && !(fileT - latest >= -60_000 && fileT - latest <= 15 * 60_000))
      mislabelled.push(`${e.raw_path}: CoinGecko's latest fetch in it (${new Date(latest).toISOString()}) does not fit the file's time`);
  }
}
for (const x of mislabelled.slice(0, 3)) console.log(`       ${x}`);
ok(mislabelled.length === 0, mislabelled.length ? `${mislabelled.length} evidence entries disagree with their file (url, time, content or duplicate)` : "every evidence entry's url and time agree with its stored file and its contents, and none is cited twice");
// 2c. The evidence hash chain (anchors.jsonl): every cited response must be in the run the collector
// chained it into, with the same sha256, and the chain must be internally consistent. Offline this only
// shows the files and the chain agree; --chain checks the chain against heads published on devnet.
const chainLines = readAnchors(BASE);
const runOfFile = new Map<string, { run: number; sha: string }>();
for (const l of chainLines) for (const [p, h] of l.files) runOfFile.set(p, { run: l.run, sha: h });
const citedRuns = new Set<number>();
if (!chainLines.length) console.log(`       (no evidence chain (anchors.jsonl) in ${BASE}: responses are not tied to the time they were collected)`);
else {
  const probs = chainProblems(chainLines);
  for (const x of probs.slice(0, 3)) console.log(`       ${x}`);
  ok(probs.length === 0, `the evidence chain links up through ${chainLines.length} runs (to run ${chainLines.at(-1)!.run})`);
  const outside = ev.filter((e) => {
    const c = runOfFile.get(e.raw_path);
    if (c) citedRuns.add(c.run);
    return !c || c.sha !== e.sha256;
  });
  for (const e of outside.slice(0, 3)) console.log(`       ${e.raw_path}: ${runOfFile.has(e.raw_path) ? "a different sha256 in the chain" : "not in any run of the chain"}`);
  ok(outside.length === 0, outside.length ? `${outside.length} cited responses are not in the evidence chain as cited` : `every cited response is in the evidence chain, in ${citedRuns.size} runs`);
}

/** Coin a cited tickers file belongs to, from its path (not from the report's url). */
const coinOfPath = (p: string) => p.split("/")[2];

// 3. Payable arithmetic inside the report.
const p = r.score.payout;
const retainer = BigInt(Math.round(p.retainer_usdc * 1e6));
const expected = (retainer * BigInt(Math.floor(p.fraction * 1_000_000))) / 1_000_000n;
ok(BigInt(p.payable_micro as unknown as string) === expected, `payable ${fromMicro(BigInt(p.payable_micro as unknown as string)).toFixed(6)} USDC = floor(retainer × ${(p.fraction * 100).toFixed(4)}%)`);

/**
 * Raw files stored for a coin folder (or "_") whose fetch time is inside [from, to), from the file names:
 * those on disk and those the evidence chain lists. A file the chain lists but the disk lacks still counts,
 * so deleting a run's responses cannot hide it from the completeness checks.
 */
function rawFilesOnDisk(coinDir: string, kind: RegExp, from: number, to: number): string[] {
  const out: string[] = [];
  for (const p of runOfFile.keys()) {
    const parts = p.split("/");
    const t = fileTime(p);
    if (parts[2] === coinDir && kind.test(parts[3] ?? "") && t !== null && t >= from && t + 1000 <= to) out.push(p);
  }
  for (let d = Date.parse(new Date(from).toISOString().slice(0, 10)); d < to; d += 86_400_000) {
    const day = new Date(d).toISOString().slice(0, 10);
    const dir = join(BASE, "raw", day, coinDir);
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir)) {
      const m = /^(\d\d)(\d\d)(\d\d)-/.exec(f);
      if (!m || !kind.test(f)) continue;
      const t = Date.parse(`${day}T${m[1]}:${m[2]}:${m[3]}Z`);
      // File names keep whole seconds; leave a one-second margin at both ends rather than guess.
      if (t >= from && t + 1000 <= to) out.push(join("raw", day, coinDir, f));
    }
  }
  return [...new Set(out)];
}
function otherCoinDirs(): string[] {
  const s = new Set<string>();
  const root = join(BASE, "raw");
  if (existsSync(root)) for (const day of readdirSync(root)) for (const c of readdirSync(join(root, day))) if (c !== "_" && c !== r.mandate.coin_id) s.add(c);
  // And every token the evidence chain lists, so deleting a token's folder cannot take it out of the count.
  for (const p of runOfFile.keys()) { const c = p.split("/")[2]; if (c && c !== "_" && c !== r.mandate.coin_id) s.add(c); }
  return [...s];
}

// 3a. The mandate is the contract on file.
const mandateFile = join(ROOT, "config", "mandates", `${r.mandate.id}.yaml`);
if (existsSync(mandateFile)) {
  // The terms in force for this period: a later change to the mandate never rewrites an earlier period.
  const old = mandateVersions(r.mandate.id).find((v) => Date.parse(r.period.start) < v.until);
  const same = canonical(loadMandate(r.mandate.id, Date.parse(r.period.start))) === canonical(r.mandate);
  ok(same, `mandate matches ${relative(process.cwd(), old?.file ?? mandateFile)}${old ? ", the terms in force for this period" : ""}`);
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
/** Pages of any later run of this token in the same slot as a sample's response. */
const tokenPages = Object.values(r.evidence ?? {}).filter((x) => x.raw_path.split("/")[2] === r.mandate.coin_id && /-tickers_p\d+\.json\.gz$/.test(x.raw_path));
function laterRunPages(fid: number, at: string): number[] {
  const slot = slotOf(at);
  const firsts = tokenPages.filter((x) => /-tickers_p1\./.test(x.raw_path) && slotOf(x.fetched_at) === slot && x.fetched_at > at && x.fetch_id !== fid);
  if (!firsts.length) return [];
  const from = firsts.map((x) => x.fetched_at).sort()[0];
  return tokenPages.filter((x) => slotOf(x.fetched_at) === slot && x.fetched_at >= from).map((x) => x.fetch_id);
}
let checked = 0;
const bad: string[] = [];
const seenSlot = new Set<string>();
const slotOf = (iso: string) => Math.floor(Date.parse(iso) / (r.mandate.sample_interval_min * 60_000));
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
    if (smp.sampled_at !== e.fetched_at) { bad.push(`${where}: sampled_at is not the cited response's fetch time ${e.fetched_at}`); continue; }
    if (seenSlot.has(`${v.venue}|${sl.slot}`)) { bad.push(`${where}: a second sample in the same slot`); continue; }
    seenSlot.add(`${v.venue}|${sl.slot}`);
    // Two runs in one slot (a restart): the scorer keeps the later run's sample, so an earlier one is only
    // allowed if the later run did not list this venue at all.
    const later = laterRunPages(smp.fetch_id!, e.fetched_at);
    if (later.some((x) => (rawJson(x)?.tickers ?? []).some((tk: any) => bare(normalizeTickers(r.mandate.symbol, [tk])[0].venue) === bare(v.venue)))) {
      bad.push(`${where}: a later run in the same slot lists this venue; its sample should be used`);
      continue;
    }
    if ((smp.last_fetch_at ?? null) !== (t.last_fetch_at ?? null)) { bad.push(`${where}: last_fetch_at differs from the ticker's`); continue; }
    if (!same(smp.spread_pct, t.bid_ask_spread_percentage) || !same(smp.depth_up_usd, t.cost_to_move_up_usd) || !same(smp.depth_down_usd, t.cost_to_move_down_usd) || !same(smp.volume_usd, t.converted_volume?.usd) || !!smp.is_stale !== !!t.is_stale) {
      bad.push(`${where}: values differ from ticker #${smp.rank} of fetch ${smp.fetch_id}`);
      continue;
    }
    if (ob?.pool) {
      // The pin, by the collector's own rule (same DEX and quote, 24h volume within 1.5x), against the same run's pools response.
      const pe = smp.pool_fetch_id ? r.evidence?.[smp.pool_fetch_id] : undefined;
      // That pools response is this token's (by mint) and from the same run (same slot).
      const pj = pe && /\/pools/.test(pe.url) && pe.url.includes(r.mandate.mint) && slotOf(pe.fetched_at) === slotOf(smp.sampled_at) ? rawJson(smp.pool_fetch_id!) : null;
      if (!pj) { bad.push(`${where}: no cited pools response of this token from the same run`); continue; }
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

  const wrongPrice = r.context.prices.filter(([coin, at, usd, fid]) => !fid || !r.evidence?.[fid] || !["solana", "bitcoin"].includes(coin) || at !== r.evidence[fid].fetched_at || !same(rawJson(fid)?.[coin]?.usd, usd)).length;
  const citedPrices = new Set(r.context.prices.map((p) => p[3] && r.evidence?.[p[3]]?.raw_path));
  const priceFrom = pStart - 2 * 3600_000;
  const uncitedPrices = rawFilesOnDisk("_", /-simple_price\.json\.gz$/, priceFrom, pEnd).filter((f) => !citedPrices.has(f));
  ok(wrongPrice === 0 && uncitedPrices.length === 0, `${r.context.prices.length - wrongPrice} of ${r.context.prices.length} SOL/BTC prices match their cited /simple/price response (time and value)${uncitedPrices.length ? `; ${uncitedPrices.length} stored price responses in the window are not cited` : "; every stored price response in the window is cited"}`);

  // Completeness: every tickers response of this token stored for the period is cited (none dropped to hide a bad run).
  const cited = new Set(Object.values(r.evidence ?? {}).map((e) => e.raw_path));
  const uncited = rawFilesOnDisk(r.mandate.coin_id, /-tickers_p\d+\.json\.gz$/, pStart, pEnd).filter((f) => !cited.has(f));
  ok(uncited.length === 0, uncited.length ? `${uncited.length} stored tickers responses of ${r.mandate.coin_id} in the period are not cited (e.g. ${uncited[0]})` : `every stored tickers response of ${r.mandate.coin_id} in the period is cited`);

  const want = new Map<string, Set<string>>();
  let verdictBad = 0;
  for (const v of r.verdicts ?? []) {
    const f = resolve(BASE, v.file);
    const inside = !relative(join(BASE, "investigations"), f).startsWith("..");
    const body = inside && existsSync(f) ? readFileSync(f) : null;
    const inv = body ? JSON.parse(body.toString("utf8")) : null;
    const good = !!inv && (!v.sha256 || createHash("sha256").update(body!).digest("hex") === v.sha256) && inv.finding?.classification === v.classification && inv.incident?.start === v.start && inv.incident?.end === v.end && inv.incident?.venue === v.venue;
    if (!good) { verdictBad++; console.log(`       verdict ${v.venue} ${v.start}: investigation file missing, outside investigations/, changed, or saying something else`); }
    if (v.applied) {
      if (v.classification !== "excused" || !good || !v.sha256) verdictBad++;
      // Re-run the code-side corroboration from the other tokens' cited responses, and check none was left out.
      const k = v.corroboration;
      const fids = k?.fetch_ids ?? [];
      const responses: TickersResponse[] = [];
      let missing = 0;
      for (const id of fids) {
        const e = r.evidence?.[id];
        const coin = e && /-tickers_p\d+\.json\.gz$/.test(e.raw_path) ? coinOfPath(e.raw_path) : null;
        const j = e && coin && coin !== r.mandate.coin_id ? rawJson(id) : null;
        if (!j) { missing++; continue; }
        responses.push({ coin: coin!, fetched_at: e!.fetched_at, page: Number(/[?&]page=(\d+)/.exec(e!.url)?.[1] ?? 1), tickers: j.tickers ?? [] });
      }
      const vs = Date.parse(v.start), ve = Date.parse(v.end);
      const citedHere = new Set(fids.map((id) => r.evidence?.[id]?.raw_path));
      const left = otherCoinDirs().flatMap((c) => rawFilesOnDisk(c, /-tickers_p\d+\.json\.gz$/, vs - BASELINE_HOURS * 3600_000, ve)).filter((x) => !citedHere.has(x));
      const again = decide(exchangeOf(v.venue), windowsFromResponses(exchangeOf(v.venue), responses, vs, ve, r.mandate.sample_interval_min));
      const corroborated = !!k && missing === 0 && left.length === 0 && again.ok;
      if (!corroborated) {
        verdictBad++;
        console.log(`       verdict ${v.venue} ${v.start}: corroboration does not hold on the cited data (${!k ? "none recorded" : missing ? `${missing} cited responses unreadable` : left.length ? `${left.length} stored responses of other tokens not cited` : again.basis})`);
      }
      const set = want.get(v.venue) ?? new Set<string>();
      for (const x of outageSlots({ venue: v.venue, start: v.start, end: v.end } as any, r.mandate.sample_interval_min)) set.add(x);
      want.set(v.venue, set);
    }
  }
  const key = (m: Map<string, Set<string>> | Record<string, string[]>) => canonical(Object.fromEntries([...(m instanceof Map ? m : new Map(Object.entries(m).map(([k, xs]) => [k, new Set(xs)])))].filter(([, xs]) => xs.size).map(([k, xs]) => [k, [...xs].sort()])));
  ok(verdictBad === 0 && key(want) === key(r.context.excused_slots), `excused slots are exactly those of the ${(r.verdicts ?? []).filter((v) => v.applied).length} applied verdict(s), each backed by its investigation file and re-corroborated from cited data`);
}

// 3e. Loaned inventory: balances re-read from the cited wallet responses, the floor recomputed, and the
// transfer alerts re-derived from the cited transfers responses where this folder has them.
let invAgain: InventoryScore | undefined;
if (r.mandate.loan) {
  const loan = r.mandate.loan;
  const pS = Date.parse(r.period.start), pE = Date.parse(r.period.end);
  const isKind = (k: string) => (e: { raw_path: string }) => new RegExp(`-${k}\\.json\\.gz$`).test(e.raw_path);
  const balEv = Object.values(r.evidence ?? {}).filter(isKind("wallet_balances"));
  const trEv = Object.values(r.evidence ?? {}).filter(isKind("wallet_transfers"));
  // What was stored, by the chain and the disk: the report cannot opt out by citing nothing.
  const balStored = rawFilesOnDisk(r.mandate.coin_id, /-wallet_balances\.json\.gz$/, pS, pE);
  // Up to the slot after the period, but not past when the report was made (later fetches did not exist yet).
  const trStored = rawFilesOnDisk(r.mandate.coin_id, /-wallet_transfers\.json\.gz$/, pS, Math.min(pE + r.mandate.sample_interval_min * 60_000, Date.parse(r.generated_at ?? r.period.end)));
  const uncitedBal = balStored.filter((f) => !balEv.some((e) => e.raw_path === f));
  const uncitedTr = trStored.filter((f) => !trEv.some((e) => e.raw_path === f));
  if (!r.inventory) ok(false, "the mandate lends tokens to the market maker but the report has no loaned-inventory section");
  else if (!balEv.length && !balStored.length) console.log("       (no wallet-balance response was stored for the period: balances were read over Solana RPC, which leaves none, so they are not re-checked)");
  else {
    const samples = balEv.flatMap((e) => {
      const wallet = /\/wallets\/([^/]+)\/balances/.exec(e.url)?.[1];
      const j = rawJson(e.fetch_id);
      return wallet && j ? [{ wallet, mint: r.mandate.mint, sampled_at: e.fetched_at, balance: balanceOf(j, r.mandate.mint), fetch_id: e.fetch_id } as any] : [];
    });
    // Transfers: union of every cited response (a transfer can appear in several), by id.
    const trJson = trEv.map((e) => ({ e, j: rawJson(e.fetch_id) }));
    const trReadable = trJson.every((x) => x.j);
    const transfers = new Map<string, TransferRow>();
    if (trReadable) for (const { e, j } of trJson) { const w = /\/wallets\/([^/]+)\/transfers/.exec(e.url)?.[1]; if (w) for (const t of transfersOf(j, w, r.mandate.mint, r.mandate.id)) transfers.set(t.id, t); }
    const again = scoreInventory(loan, samples, [...transfers.values()], pS, pE, r.mandate.sample_interval_min);
    const transferAlerts = (a: InventoryScore) => canonical(a.alerts.filter((x) => x.kind !== "below_floor"));
    invAgain = trReadable ? again : { ...again, alerts: [...again.alerts, ...r.inventory.alerts.filter((a) => a.kind !== "below_floor")] };
    const floorAlerts = (a: InventoryScore) => canonical(a.alerts.filter((x) => x.kind === "below_floor"));
    ok(canonical(again.series) === canonical(r.inventory.series) && again.covered === r.inventory.covered && again.slots === r.inventory.slots && again.below_floor_slots === r.inventory.below_floor_slots && floorAlerts(again) === floorAlerts(r.inventory) && again.floor === r.inventory.floor && uncitedBal.length === 0,
      `loaned-inventory balances in ${again.covered} of ${again.slots} slots and the floor alerts match the cited wallet responses${uncitedBal.length ? `; ${uncitedBal.length} stored balance responses are not cited` : ", and every stored one is cited"}`);
    if (trReadable)
      ok(transferAlerts(again) === transferAlerts(r.inventory) && same(again.outflow_total, r.inventory.outflow_total) && uncitedTr.length === 0,
        `transfer alerts and outflows match the ${trEv.length} cited transfers responses${uncitedTr.length ? `; ${uncitedTr.length} stored transfers responses are not cited` : ""}`);
    else {
      ok(uncitedTr.length === 0, `every stored transfers response is cited (${trEv.length})`);
      console.log(`       (transfer alerts not re-derived: the transfers responses carry traders' addresses and are not in this folder; their hashes are in the evidence chain)`);
    }
  }
}

// 3d. Re-score from those inputs.
if (r.context) {
  const excused = new Map(Object.entries(r.context.excused_slots).map(([v, xs]) => [v, new Set(xs)]));
  const up = new Set(r.context.monitor_slots.map((x) => Date.parse(x)));
  const re = scorePeriod(r.mandate, samplesByVenue, Date.parse(r.period.start), Date.parse(r.period.end), contextFromPrices(r.context.prices), excused, up);
  const nExc = [...excused.values()].reduce((a, x) => a + x.size, 0);
  ok(re.uptime === r.score.uptime, `re-scored blended uptime ${re.uptime === null ? "n/a" : (re.uptime * 100).toFixed(3) + "%"} matches the report${nExc ? ` (${nExc} slots excused by the corroborated verdicts listed in the report)` : ""}`);
  ok(re.payout.payable_micro === BigInt(r.score.payout.payable_micro as unknown as string), `re-scored payable ${fromMicro(re.payout.payable_micro).toFixed(6)} USDC matches the report`);

  // 3f. Guardrails: every one the report trips must carry the human's override in the hashed approvals,
  // by the same rule settlement uses. Without it the report was never allowed to be paid.
  const base = scorePeriod(r.mandate, samplesByVenue, Date.parse(r.period.start), Date.parse(r.period.end), contextFromPrices(r.context.prices), new Map(), up);
  const retainerMicro = base.payout.payable_micro + base.payout.withheld_micro;
  const shift = reclassShift(base.payout.payable_micro, re.payout.payable_micro, retainerMicro);
  // From what verify re-derived, not from what the report says about itself (basis, incidents, coverage).
  const derived = { ...r, score: re, incidents: incidentsFrom(re, r.mandate.incident_min_minutes), inventory: invAgain ?? r.inventory } as Report;
  ok(canonical(derived.incidents) === canonical(r.incidents) && re.payout.basis === r.score.payout.basis, `the report's ${r.incidents.length} incidents and its pay basis (${r.score.payout.basis}) are what the re-scoring finds`);
  const need = requiredApprovals(r.mandate, derived, unresolvedIn(derived), shift).filter((x) => !(r.approvals ?? []).includes(x.flag));
  const needFlags = [...new Set(need.map((x) => x.flag))];
  if (isSettlementPeriod && need.length) {
    notPayable = needFlags;
    console.log(`  HOLD not payable until a human passes ${needFlags.join(", ")}:`);
    for (const g of need) console.log(`       - ${g.reason}`);
  } else if (isSettlementPeriod) ok(true, `every guardrail the report trips carries a human override in it${r.approvals?.length ? ` (${r.approvals.join(", ")})` : " (none tripped)"}`);
  else if (need.length) console.log(`       (as a settlement this window would need a human to pass ${needFlags.join(", ")})`);
} else ok(false, "report has no scoring context (made by an older version): cannot re-score");

// 4. On-chain: published evidence-chain heads, then the vault transaction's memo and the transfer it would make.
// --anchors runs only this part (tamper uses it); --chain runs it and the payment check below.
// A devnet read that fails (public RPC rate limits, an outage) is not a verdict on the report: it says so and
// exits 4, so neither a judge nor tamper mistakes it for a failed check.
let rpcError: string | null = null;
try {
  if ((args.includes("--chain") || args.includes("--anchors")) && !chainLines.length) ok(false, "no evidence chain to check against devnet");
  if ((args.includes("--chain") || args.includes("--anchors")) && chainLines.length) {
    const { loadState } = await import("../settle/squads.ts");
    const { agentKeyOf, checkAgainstPublished, publishedAnchors, ANCHOR_LAG_MS } = await import("../settle/anchor-chain.ts");
    // The contract names the agent key; the local state file is only a fallback, and then says so.
    const st = loadState(BASE);
    const pinned = r.mandate.squads?.agent || undefined;
    const local = st ? agentKeyOf(st) : undefined;
    const agent = pinned ?? local;
    if (!pinned && local) console.log("       (the mandate does not pin the agent key yet, so the one in squads-devnet.json is taken as given)");
    if (pinned && local && pinned !== local) ok(false, "squads-devnet.json names a different agent key than the mandate");
    if (!agent) ok(false, "no agent key in the mandate or squads-devnet.json: cannot look up published evidence-chain heads");
    else {
      const msAddr = r.mandate.squads?.multisig || st?.multisig;
      if (msAddr) {
        const { multisigMembers } = await import("../settle/anchor-chain.ts");
        ok((await multisigMembers(msAddr)).includes(agent), `the agent key is a member of multisig ${msAddr} on devnet`);
      }
      // Only heads for runs from the earliest one this report cites onward bear on it (fewer devnet reads).
      const runAt = new Map(chainLines.map((l) => [l.run, Date.parse(l.at)]));
      const since = Math.min(pStart, ...[...citedRuns].map((run) => runAt.get(run) ?? pStart));
      // and up to two hours past the period's end, where checkAgainstPublished looks for the closing head.
    const pub = await publishedAnchors(agent, { since, until: Number.isNaN(pEnd) ? undefined : pEnd + 2 * ANCHOR_LAG_MS });
      const { conflicts, anchored, reachesEnd } = checkAgainstPublished(chainLines, pub, pEnd);
      for (const c of conflicts.slice(0, 3)) console.log(`       run ${c.run}: devnet says head ${c.head.slice(0, 16)}… (${c.sig.slice(0, 16)}…), the chain says otherwise`);
      ok(pub.length > 0 && conflicts.length === 0, !pub.length ? "the agent has published no evidence-chain heads on devnet" : conflicts.length ? `${conflicts.length} of ${pub.length} evidence-chain heads the agent published on devnet since ${new Date(since).toISOString().slice(0, 16)}Z contradict the chain (rebuilt or renumbered)` : `${pub.length} evidence-chain heads the agent published on devnet since ${new Date(since).toISOString().slice(0, 16)}Z agree with the chain`);
      ok(reachesEnd, `the chain reaches a head the agent published after the period ended (so no run in the period can be left out or swapped)`);
      const late = [...citedRuns].filter((run) => !anchored(run));
      ok(late.length === 0, late.length ? `${late.length} of ${citedRuns.size} runs behind this report were not anchored on devnet within ${ANCHOR_LAG_MS / 60_000} min (first: run ${Math.min(...late)})` : `all ${citedRuns.size} runs behind this report were anchored on devnet within ${ANCHOR_LAG_MS / 60_000} min of collection`);
    }
  }
  if (args.includes("--chain")) {
    const { findPeriodOnChain, loadState, overlappingOnChain, vaultTxOf } = await import("../settle/squads.ts");
    const periodId = `${r.mandate.id}:${r.period.start}/${r.period.end}`;
    const s = loadState(BASE);
    const ledgerFile = join(BASE, "settlements", `${r.mandate.id}.json`);
    const entry = existsSync(ledgerFile) ? JSON.parse(readFileSync(ledgerFile, "utf8"))[periodId] : undefined;
    // The contract names the multisig and payee when they are fixed; then the local state file must agree with it.
    const ms = r.mandate.squads;
    const mismatch = s && ms?.multisig && (ms.multisig !== s.multisig || (ms.payee && ms.payee !== s.payee) || (ms.usdc_mint && ms.usdc_mint !== s.usdcMint));
    if (!s) ok(false, `no squads-devnet.json in ${BASE}: cannot check the chain`);
    else if (mismatch) ok(false, "squads-devnet.json names a different multisig, payee or mint than the mandate");
    else {
      if (!ms?.multisig) console.log("       (the mandate does not name a multisig yet, so the one in squads-devnet.json is taken as given)");
      // One payment per period, and no other proposal for an overlapping window (the same days paid twice).
      const named = await overlappingOnChain(s, r.mandate.id, pStart, pEnd);
      for (const x of named.slice(0, 3)) console.log(`       #${x.index}: ${x.memo.slice(0, 120)}`);
      ok(named.length <= 1 && named.every((x) => x.memo.startsWith(`kept:v1 ${periodId} `)), named.length > 1 || named.some((x) => !x.memo.startsWith(`kept:v1 ${periodId} `)) ? `${named.length} vault transactions on devnet pay windows overlapping this period` : "no other vault transaction on devnet pays a period overlapping this one (last 500 checked)");
      const idx = entry?.transactionIndex || (await findPeriodOnChain(s, periodId));
      const tx = idx ? await vaultTxOf(s, BigInt(idx)) : null;
      if (notPayable) ok(!tx, tx ? `vault transaction #${idx} pays a report that no human cleared (${notPayable.join(", ")})` : `no vault transaction on devnet pays this held period`);
      else if (!tx) ok(false, `no vault transaction on devnet for ${periodId}`);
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
} catch (e) {
  rpcError = String((e as Error)?.message ?? e).split("\n")[0].slice(0, 200);
  console.log(`ERROR could not read devnet: ${rpcError}`);
  console.log("       (set SQUADS_RPC_URL to a devnet RPC with higher limits, or run again in a minute)");
}

if (failed) console.log(`\n${failed} check(s) failed.`);
else if (rpcError) console.log("\nINCONCLUSIVE: the offline checks passed, but devnet could not be read.");
else if (notPayable) console.log(`\nAll checks passed. NOT PAYABLE: the period is held until a human passes ${notPayable.join(", ")}.`);
else console.log("\nAll checks passed.");
process.exit(failed ? 1 : rpcError ? 4 : notPayable ? 3 : 0);
