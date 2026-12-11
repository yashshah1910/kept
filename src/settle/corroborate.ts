/**
 * Code-side check on an "excused" verdict. Claude's classification only moves money when the
 * stored evidence independently supports an excuse the mandate allows:
 *  exchange-wide degradation: at least half (and at least three) of the other tokens Kept samples
 *  on the same exchange were degraded during the incident window: missing or stale in at least half
 *  of the window's runs (and at least twice as often as in the hours before), or with a median spread
 *  at least twice their own prior median. One blip per token, or a token that is always stale, is not enough.
 * Market moves are not corroborated here: the scorer already excuses each slot in which SOL or BTC
 * moved past the mandate's threshold, from the cited prices, so the breach slots left in an incident
 * are by construction outside such moves.
 * Otherwise the verdict is treated as needing a human. News text never counts as corroboration.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { DATA_DIR } from "../env.ts";
import { db } from "../store.ts";
import type { CgTicker } from "../cg.ts";
import { normalizeTickers } from "../collector/normalize.ts";
import { median } from "../sla/score.ts";
import type { Mandate, Outage } from "../sla/types.ts";

export interface Corroboration { ok: boolean; basis: string; /** The raw tickers responses read (other tokens, baseline and incident window). */ fetch_ids?: number[] }
export type Corroborator = (incident: Outage) => Corroboration;

export const EXCHANGE_WIDE_SHARE = 0.5;
export const WIDENING_FACTOR = 2;
/** At least this many other tokens on the exchange, so one odd listing cannot excuse an incident. */
export const MIN_OTHER_TOKENS = 3;

export interface TokenWindow {
  /** Spread samples (non-stale) before the incident, for the token's own baseline. */
  before: number[];
  /** The token was sampled on this exchange in the hour before the incident, so its absence during it means something. */
  recent?: boolean;
  /** Samples during the incident window. */
  during: Array<{ spread_pct: number | null; is_stale: boolean }>;
  /** Runs during the window that fetched this token and did not list it on the exchange. */
  missing?: number;
  /** Runs during the window that fetched this token (listed or not). */
  runs?: number;
  /** Runs during the window in which every listing of the token on the exchange was stale. */
  staleRuns?: number;
  /** Runs in the baseline hours before, and how many of them were missing the exchange or all stale. */
  priorRuns?: number;
  priorBadRuns?: number;
}

/** A token counts as missing or stale only if it was so in at least this share of the window's runs. */
export const BAD_RUN_SHARE = 0.5;

/** Pure: share of other tokens on the exchange that were degraded during the window. */
export function exchangeWideShare(tokens: Map<string, TokenWindow>): { share: number; degraded: number; total: number } {
  let degraded = 0, total = 0;
  for (const w of tokens.values()) {
    if (!w.before.length) continue; // no baseline: not evidence either way
    // Not fetched at all during the window (a collector error, not the exchange): no evidence either way.
    if (!w.during.length && !w.missing) continue;
    total++;
    const base = median(w.before)!;
    const live = w.during.filter((s) => !s.is_stale && s.spread_pct !== null).map((s) => s.spread_pct!);
    // Absent counts only when Kept did fetch the token and the exchange was not in the response, and the
    // token was on that exchange in the hour before.
    const missing = w.recent !== false ? (w.missing ?? 0) : 0;
    const runs = (w.runs ?? w.during.length + (w.missing ?? 0)) - ((w.missing ?? 0) - missing);
    const badRuns = missing + (w.staleRuns ?? w.during.filter((s) => s.is_stale).length);
    const share = runs > 0 ? badRuns / runs : 0;
    const usual = w.priorRuns ? (w.priorBadRuns ?? 0) / w.priorRuns : 0;
    const stale = share >= BAD_RUN_SHARE && share >= WIDENING_FACTOR * usual;
    const wide = live.length > 0 && base > 0 && median(live)! >= WIDENING_FACTOR * base;
    if (stale || wide) degraded++;
  }
  return { share: total ? degraded / total : 0, degraded, total };
}

export function exchangeOf(venue: string): string {
  return venue.split(":")[0];
}

/** One stored tickers response of another token: what both the agent and `verify` read. */
export interface TickersResponse { coin: string; fetched_at: string; page: number; tickers: CgTicker[] }

export const BASELINE_HOURS = 6;

/**
 * Pure: each other token's spread on exchange `ex` before and during [start, end), read straight from
 * raw tickers responses. Pages of one run are numbered together so `#2` pools are skipped as the collector does.
 */
export function windowsFromResponses(ex: string, responses: TickersResponse[], start: number, end: number, intervalMin: number): Map<string, TokenWindow> {
  const step = intervalMin * 60_000;
  const runs = new Map<string, TickersResponse[]>();
  for (const r of responses) {
    const k = `${r.coin}|${Math.floor(Date.parse(r.fetched_at) / step)}`;
    (runs.get(k) ?? runs.set(k, []).get(k)!).push(r);
  }
  const by = new Map<string, TokenWindow>();
  for (const pages of runs.values()) {
    pages.sort((a, b) => a.page - b.page);
    const seen = new Map<string, number>();
    const t0 = Date.parse(pages[0].fetched_at);
    let listed = false, allStale = true, allStaleBefore = true;
    for (const pg of pages) {
      const t = Date.parse(pg.fetched_at);
      if (t < start - BASELINE_HOURS * 3600_000 || t >= end) continue;
      for (const row of normalizeTickers("?", pg.tickers ?? [], (pg.page - 1) * 100, seen)) {
        if (row.exchange !== ex || row.venue.includes("#")) continue;
        listed = true;
        const w = by.get(pg.coin) ?? { before: [], during: [], recent: false };
        if (t < start) {
          if (!row.is_stale && row.spread_pct !== null) w.before.push(row.spread_pct);
          if (!row.is_stale) allStaleBefore = false;
          if (t >= start - 3600_000) w.recent = true;
        } else {
          w.during.push({ spread_pct: row.spread_pct, is_stale: !!row.is_stale });
          if (!row.is_stale) allStale = false;
        }
        by.set(pg.coin, w);
      }
    }
    if (t0 >= start - BASELINE_HOURS * 3600_000 && t0 < start) {
      const w = by.get(pages[0].coin) ?? { before: [], during: [], recent: false };
      w.priorRuns = (w.priorRuns ?? 0) + 1;
      if (!listed || allStaleBefore) w.priorBadRuns = (w.priorBadRuns ?? 0) + 1;
      by.set(pages[0].coin, w);
    }
    if (t0 >= start && t0 < end) {
      const w = by.get(pages[0].coin) ?? { before: [], during: [], recent: false };
      w.runs = (w.runs ?? 0) + 1;
      if (!listed) w.missing = (w.missing ?? 0) + 1;
      else if (allStale) w.staleRuns = (w.staleRuns ?? 0) + 1;
      by.set(pages[0].coin, w);
    }
  }
  return by;
}

/** Other tokens the exchange actually listed around the incident (a response without the exchange doesn't count). */
const listed = (windows: Map<string, TokenWindow>) => [...windows.values()].filter((w) => w.before.length || w.during.length).length;

/** Pure: the corroboration decision from the windows. */
export function decide(ex: string, windows: Map<string, TokenWindow>): Corroboration {
  const x = exchangeWideShare(windows);
  if (x.total >= MIN_OTHER_TOKENS && x.share >= EXCHANGE_WIDE_SHARE)
    return { ok: true, basis: `${x.degraded} of ${x.total} other tokens on ${ex} were missing or stale in at least half the incident's runs (and twice as often as before), or at least ${WIDENING_FACTOR}x wider than usual` };
  return {
    ok: false,
    basis: x.total
      ? `only ${x.degraded} of ${x.total} other tokens on ${ex} were degraded (needs half and at least ${MIN_OTHER_TOKENS})`
      : listed(windows)
        ? `none of the ${listed(windows)} other token(s) listed on ${ex} has data from before the incident to compare with`
        : `no other token on ${ex} to compare with`,
  };
}

const cache = new Map<string, Corroboration>();

/** Corroborator over the stored raw responses. Returns the fetches it read, so the report can cite them. */
export function corroborator(m: Mandate): Corroborator {
  return (inc) => {
    const key = `${m.id}|${inc.venue}|${inc.start}|${inc.end}`;
    if (cache.has(key)) return cache.get(key)!;
    const start = Date.parse(inc.start), end = Date.parse(inc.end);
    const ex = exchangeOf(inc.venue);
    const rows = db()
      .prepare(`SELECT id, coin_id, kind, fetched_at, raw_path FROM fetches WHERE kind LIKE 'tickers_p%' AND coin_id IS NOT NULL AND coin_id != ?
                AND fetched_at >= ? AND fetched_at < ? ORDER BY id`)
      .all(m.coin_id, new Date(start - BASELINE_HOURS * 3600_000).toISOString(), new Date(end).toISOString()) as any[];
    const responses: TickersResponse[] = [];
    for (const r of rows) {
      const abs = join(DATA_DIR, r.raw_path);
      if (!existsSync(abs)) continue;
      responses.push({ coin: r.coin_id, fetched_at: r.fetched_at, page: Number(/tickers_p(\d+)/.exec(r.kind)?.[1] ?? 1), tickers: JSON.parse(gunzipSync(readFileSync(abs)).toString("utf8")).tickers ?? [] });
    }
    const out = { ...decide(ex, windowsFromResponses(ex, responses, start, end, m.sample_interval_min)), fetch_ids: rows.map((r) => r.id as number) };
    cache.set(key, out);
    if (cache.size > 500) cache.delete(cache.keys().next().value!);
    return out;
  };
}
