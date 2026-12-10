/**
 * Code-side check on an "excused" verdict. Claude's classification only moves money when the
 * stored evidence independently supports an excuse the mandate allows:
 *  - exchange-wide degradation: at least half (and at least three) of the other tokens Kept samples
 *    on the same exchange were stale, missing, or at least twice as wide as their own prior
 *    median during the incident window; or
 *  - a market move: SOL or BTC moved at least the mandate's threshold over an hour inside the window.
 * Otherwise the verdict is treated as needing a human. News text never counts as corroboration.
 */
import { db } from "../store.ts";
import { loadMarketContext } from "../sla/load.ts";
import { median } from "../sla/score.ts";
import type { Mandate, Outage } from "../sla/types.ts";

export interface Corroboration { ok: boolean; basis: string }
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
}

/** Pure: share of other tokens on the exchange that were degraded during the window. */
export function exchangeWideShare(tokens: Map<string, TokenWindow>): { share: number; degraded: number; total: number } {
  let degraded = 0, total = 0;
  for (const w of tokens.values()) {
    if (!w.before.length) continue; // no baseline: not evidence either way
    total++;
    const base = median(w.before)!;
    const live = w.during.filter((s) => !s.is_stale && s.spread_pct !== null).map((s) => s.spread_pct!);
    const stale = (w.during.length === 0 && w.recent !== false) || w.during.some((s) => s.is_stale);
    const wide = live.length > 0 && base > 0 && median(live)! >= WIDENING_FACTOR * base;
    if (stale || wide) degraded++;
  }
  return { share: total ? degraded / total : 0, degraded, total };
}

export function exchangeOf(venue: string): string {
  return venue.split(":")[0];
}

/** DB-backed corroborator for a mandate. */
export function corroborator(m: Mandate): Corroborator {
  return (inc) => {
    const start = Date.parse(inc.start), end = Date.parse(inc.end);
    const ex = exchangeOf(inc.venue);
    const rows = db()
      .prepare(`SELECT coin_id, sampled_at, spread_pct, is_stale FROM tickers
                WHERE exchange = ? AND coin_id != ? AND venue NOT LIKE '%#%' AND sampled_at >= ? AND sampled_at < ?`)
      .all(ex, m.coin_id, new Date(start - 6 * 3600_000).toISOString(), new Date(end).toISOString()) as any[];
    const by = new Map<string, TokenWindow>();
    for (const r of rows) {
      const w = by.get(r.coin_id) ?? { before: [], during: [], recent: false };
      const t = Date.parse(r.sampled_at);
      if (t < start) {
        if (!r.is_stale && r.spread_pct !== null) w.before.push(r.spread_pct);
        if (t >= start - 3600_000) w.recent = true;
      }
      else w.during.push({ spread_pct: r.spread_pct, is_stale: !!r.is_stale });
      by.set(r.coin_id, w);
    }
    const x = exchangeWideShare(by);
    if (x.total >= MIN_OTHER_TOKENS && x.share >= EXCHANGE_WIDE_SHARE)
      return { ok: true, basis: `${x.degraded} of ${x.total} other tokens on ${ex} were stale or at least ${WIDENING_FACTOR}x wider than usual during the incident` };

    const thr = m.excuses.market_move_pct_1h;
    if (thr) {
      const ctx = loadMarketContext(start, end);
      let worst = 0;
      for (let t = start; t < end; t += m.sample_interval_min * 60_000) worst = Math.max(worst, ctx.marketMove1h(t) ?? 0);
      if (worst >= thr) return { ok: true, basis: `SOL or BTC moved ${worst.toFixed(1)}% in an hour during the incident (threshold ${thr}%)` };
    }
    return {
      ok: false,
      basis: x.total
        ? `only ${x.degraded} of ${x.total} other tokens on ${ex} were degraded, and no market move reached the threshold`
        : `no other token on ${ex} to compare with, and no market move reached the threshold`,
    };
  };
}
