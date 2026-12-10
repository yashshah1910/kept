/** Build a period report: the scored SLA plus the evidence behind every figure. */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "./env.ts";
import { db } from "./store.ts";
import { contextFromPrices, loadContextPrices, loadInventory, loadSamples, dataRange, monitorFetches, type PricePoint } from "./sla/load.ts";
import { scoreInventory, shortAddr, type InventoryScore } from "./sla/inventory.ts";
import { incidentsFrom, scorePeriod, slotStart, fromMicro } from "./sla/score.ts";
import type { Mandate, Outage, PeriodScore } from "./sla/types.ts";

export interface Evidence { fetch_id: number; url: string; fetched_at: string; sha256: string; raw_path: string }

export interface Report {
  kind: "kept.sla_report";
  /** 2: every scoring input is cited (pool-matching, sampling-slot, price and corroboration responses). */
  version: 1 | 2;
  generated_at: string;
  mandate: Mandate;
  period: { start: string; end: string };
  score: PeriodScore;
  incidents: Outage[];
  evidence: Record<number, Evidence>;
  attribution: "Data provided by CoinGecko (coingecko.com)";
  /** Inputs besides the samples that the score depends on, so `npm run verify` can re-score the period. */
  context?: { prices: PricePoint[]; monitor_slots: string[]; excused_slots: Record<string, string[]> };
  /** Loan-wallet watch, when the mandate lists loan wallets. */
  inventory?: InventoryScore;
  /** Guardrails a human overrode for this settlement (e.g. "--accept-unresolved"). Empty when none were. */
  approvals?: string[];
  /** Investigation verdicts applied to this report (settlement reports only). */
  verdicts?: Array<{ venue: string; start: string; end: string; classification: string; applied: boolean; file: string; sha256?: string; note?: string; corroboration?: { ok: boolean; basis: string; fetch_ids: number[] } }>;
  sha256?: string;
}

/**
 * The collected data's span. With closedSlots, it stops at the start of the slot in progress: a run that
 * lands later in that slot (a restart, the watchdog) would otherwise change what a saved report should cite.
 */
export function defaultPeriod(m: Mandate, opts: { closedSlots?: boolean } = {}): { start: number; end: number } {
  const r = dataRange(m.coin_id);
  if (!r.first) throw new Error(`No samples stored for ${m.coin_id} yet. Run the collector first.`);
  const iv = m.sample_interval_min;
  const start = slotStart(Date.parse(r.first), iv);
  let end = slotStart(Date.parse(r.last!), iv) + iv * 60_000;
  if (opts.closedSlots) end = Math.min(end, slotStart(Date.now(), iv));
  return { start, end };
}

/** Settlement period containing time t: [start, end), aligned to UTC midnight. */
export function periodAt(m: Mandate, t: number): { start: number; end: number } {
  const len = (m.settlement_period_hours ?? 24) * 3600_000;
  const start = Math.floor(t / len) * len;
  return { start, end: start + len };
}

/** The most recent settlement period that has fully elapsed within the collected data, or null. */
export function latestClosedPeriod(m: Mandate): { start: number; end: number } | null {
  const r = dataRange(m.coin_id);
  if (!r.last) return null;
  // A period is closed only once its last slot is over in wall-clock time too, not when its last sample lands:
  // a later run in that slot (a restart) would otherwise change what the proposed report should cite.
  const lastSlotEnd = Math.min(slotStart(Date.parse(r.last), m.sample_interval_min) + m.sample_interval_min * 60_000, slotStart(Date.now(), m.sample_interval_min));
  const p = periodAt(m, lastSlotEnd - 1);
  const closed = p.end <= lastSlotEnd ? p : { start: p.start - (p.end - p.start), end: p.start };
  return closed.end > Date.parse(r.first!) ? closed : null;
}

/** Every fully elapsed settlement period overlapping the collected data, oldest first, at most `max`. */
export function closedPeriods(m: Mandate, max = 7): Array<{ start: number; end: number }> {
  const latest = latestClosedPeriod(m);
  const r = dataRange(m.coin_id);
  if (!latest || !r.first) return [];
  const len = latest.end - latest.start;
  const out: Array<{ start: number; end: number }> = [];
  for (let p = latest; p.end > Date.parse(r.first) && out.length < max; p = { start: p.start - len, end: p.start }) out.unshift(p);
  return out;
}

/** The open period so far, for the dashboard: from the later of period start and first sample, to the last sample. */
export function currentPeriod(m: Mandate): { start: number; end: number; periodStart: number; periodEnd: number } {
  const d = defaultPeriod(m);
  const p = periodAt(m, d.end - 1);
  return { start: Math.max(p.start, d.start), end: d.end, periodStart: p.start, periodEnd: p.end };
}

export function buildReport(m: Mandate, start: number, end: number, excused?: Map<string, Set<string>>): Report {
  const samples = loadSamples(m, start, end);
  const prices = loadContextPrices(start, end);
  const mon = monitorFetches(m.coin_id, start, end, m.sample_interval_min);
  const up = new Set(mon.map((x) => x.slot));
  const score = scorePeriod(m, samples, start, end, contextFromPrices(prices), excused, up);
  const ids = new Set<number>();
  for (const v of score.venues)
    for (const s of v.slots) {
      if (s.sample?.fetch_id) ids.add(s.sample.fetch_id);
      if (s.sample?.pool_fetch_id) ids.add(s.sample.pool_fetch_id);
    }
  // Every input to the score is cited: the collector's sampling slots and the SOL/BTC prices too.
  for (const x of mon) ids.add(x.id);
  // Every tickers response of the token in the period, so verify can tell if one was left out.
  for (const x of db().prepare(`SELECT id FROM fetches WHERE coin_id = ? AND kind LIKE 'tickers_p%' AND fetched_at >= ? AND fetched_at < ?`).all(m.coin_id, new Date(start).toISOString(), new Date(end).toISOString()) as any[]) ids.add(x.id);
  for (const p of prices) if (p[3]) ids.add(p[3]);
  let inventory: InventoryScore | undefined;
  if (m.loan?.wallets?.length) {
    const inv = loadInventory(m, start, end);
    inventory = scoreInventory(m.loan, inv.samples, inv.transfers, start, end, m.sample_interval_min);
    for (const s of inv.samples) if (s.fetch_id) ids.add(s.fetch_id);
    // Every transfers response that could list a transfer in the period (up to the slot after it, as far
    // as it exists yet), so verify can re-derive the transfer alerts, or at least tell none was left out.
    for (const x of db().prepare(`SELECT id FROM fetches WHERE coin_id = ? AND kind = 'wallet_transfers' AND fetched_at >= ? AND fetched_at < ?`).all(m.coin_id, new Date(start).toISOString(), new Date(end + m.sample_interval_min * 60_000).toISOString()) as any[]) ids.add(x.id);
  }
  const evidence: Record<number, Evidence> = {};
  if (ids.size) {
    const rows = db().prepare(`SELECT id, url, fetched_at, sha256, raw_path FROM fetches WHERE id IN (${[...ids].join(",")})`).all() as any[];
    for (const r of rows) evidence[r.id] = { fetch_id: r.id, url: r.url, fetched_at: r.fetched_at, sha256: r.sha256, raw_path: r.raw_path };
  }
  return {
    kind: "kept.sla_report", version: 2, generated_at: new Date().toISOString(), mandate: m,
    period: { start: new Date(start).toISOString(), end: new Date(end).toISOString() },
    score, incidents: incidentsFrom(score, m.incident_min_minutes), evidence,
    attribution: "Data provided by CoinGecko (coingecko.com)",
    context: {
      prices,
      monitor_slots: [...up].sort((a, b) => a - b).map((t) => new Date(t).toISOString()),
      excused_slots: Object.fromEntries([...(excused ?? new Map())].map(([v, set]) => [v, [...set].sort()])),
    },
    ...(inventory ? { inventory } : {}),
  };
}

const replacer = (_k: string, v: unknown) => (typeof v === "bigint" ? v.toString() : v);

/** Canonical JSON (sorted keys, bigint as string). */
export function canonical(x: unknown): string {
  const sort = (v: any): any =>
    Array.isArray(v) ? v.map(sort) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort(v[k])])) : v;
  return JSON.stringify(sort(JSON.parse(JSON.stringify(x, replacer))));
}

/** Hash of everything except the hash itself and the generation time, so a re-run on the same data matches. */
/** Add fetches to a report's evidence (e.g. the other tokens' responses a corroboration read). */
export function addEvidence(r: Report, ids: Iterable<number>) {
  const want = [...new Set(ids)].filter((id) => !r.evidence[id]);
  for (let i = 0; i < want.length; i += 500) {
    const chunk = want.slice(i, i + 500);
    const rows = db().prepare(`SELECT id, url, fetched_at, sha256, raw_path FROM fetches WHERE id IN (${chunk.join(",")})`).all() as any[];
    for (const x of rows) r.evidence[x.id] = { fetch_id: x.id, url: x.url, fetched_at: x.fetched_at, sha256: x.sha256, raw_path: x.raw_path };
  }
}

export function hashReport(r: Report): string {
  const { sha256: _, generated_at: __, ...rest } = r;
  return createHash("sha256").update(canonical(rest)).digest("hex");
}

/**
 * Reports are content-addressed: the file name carries the hash, so a report a payment memo points at is
 * never overwritten by a later re-run (with a changed mandate or new verdicts) for the same period.
 */
export function saveReport(r: Report): string {
  r.sha256 = hashReport(r);
  const dir = join(DATA_DIR, "reports", r.mandate.id);
  mkdirSync(dir, { recursive: true });
  const p = join(dir, `${r.period.start.replace(/[:.]/g, "")}_${r.period.end.replace(/[:.]/g, "")}_${r.sha256.slice(0, 16)}.json`);
  if (!existsSync(p)) writeFileSync(p, JSON.stringify(r, replacer, 2));
  return p;
}

export function summarize(r: Report): string {
  const s = r.score;
  const pct = (x: number | null) => (x === null ? "  n/a" : `${(x * 100).toFixed(1).padStart(5)}%`);
  const usd = (x: number | null) => (x === null ? "n/a" : `$${Math.round(x).toLocaleString("en-US")}`);
  const lines = [
    `${r.mandate.name}${r.mandate.illustrative ? "  [ILLUSTRATIVE TERMS]" : ""}`,
    `Period ${r.period.start} → ${r.period.end}`,
    "",
    "venue                         uptime   cover  ok/breach/exc/nodata   med spread  med min depth  longest outage  vol≫depth",
  ];
  for (const v of s.venues) {
    const c = v.counts;
    lines.push(
      [
        v.venue.padEnd(28),
        pct(v.uptime),
        pct(v.coverage),
        `${c.ok}/${c.breach}/${c.excused}/${c.no_data}`.padEnd(21),
        (v.median_spread_pct === null ? "n/a" : v.median_spread_pct.toFixed(2) + "%").padStart(10),
        usd(v.median_min_depth_usd).padStart(13),
        `${v.longest_outage_min} min`.padStart(14),
        v.wash_flag ? "yes" : "",
      ].join("  "),
    );
  }
  lines.push("", `Blended uptime ${pct(s.uptime)}   evidence coverage ${pct(s.coverage)}${s.monitor_coverage !== undefined ? `   collector up ${pct(s.monitor_coverage)}` : ""}   incidents ${r.incidents.length}`);
  for (const l of s.payout.lines) lines.push(`  ${l}`);
  lines.push(`Payable ${fromMicro(s.payout.payable_micro).toFixed(6)} of ${s.payout.retainer_usdc} USDC, withheld ${fromMicro(s.payout.withheld_micro).toFixed(6)}`);
  const inv = r.inventory;
  if (inv) {
    const n = (x: number | null) => (x === null ? "n/a" : Math.round(x).toLocaleString("en-US"));
    lines.push("", `Loaned inventory: ${n(inv.last_total)} of ${n(inv.loaned)} ${r.mandate.symbol} held (${pct(inv.held_fraction)}), floor ${n(inv.floor)}, low ${n(inv.min_total)}, ${inv.covered}/${inv.slots} slots sampled`);
    if (r.mandate.loan?.note) lines.push(`  ${r.mandate.loan.note}`);
    lines.push(`  outflows ${n(inv.outflow_total)}, alerts ${inv.alerts.length}`);
    for (const a of inv.alerts.slice(0, 5))
      lines.push(`  ! ${a.at} ${a.kind === "below_floor" ? `balance ${n(a.amount)} below floor` : `${n(a.amount)} ${r.mandate.symbol} sent to unlisted ${shortAddr(a.counterparty)}`}`);
  }
  lines.push("", r.attribution);
  if (r.approvals?.length) lines.push("", `Human overrides recorded in this report: ${r.approvals.join(", ")}`);
  return lines.join("\n");
}
