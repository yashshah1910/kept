/** Read stored samples for a mandate's venues out of SQLite. */
import { db } from "../store.ts";
import { marketContextFrom, type MarketContext } from "./score.ts";
import type { Mandate, Sample } from "./types.ts";

export function loadSamples(m: Mandate, start: number, end: number): Map<string, Sample[]> {
  const rows = db()
    .prepare(`SELECT venue, sampled_at, spread_pct, depth_up_usd, depth_down_usd, volume_usd, is_stale, last_fetch_at, fetch_id
              FROM tickers WHERE coin_id = ? AND sampled_at >= ? AND sampled_at < ? ORDER BY sampled_at`)
    .all(m.coin_id, new Date(start).toISOString(), new Date(end).toISOString()) as any[];
  const want = new Set(m.venues.map((v) => v.venue));
  const out = new Map<string, Sample[]>();
  for (const r of rows) {
    if (!want.has(r.venue)) continue;
    const s: Sample = { ...r, is_stale: !!r.is_stale };
    (out.get(r.venue) ?? out.set(r.venue, []).get(r.venue)!).push(s);
  }
  return out;
}

export function loadMarketContext(start: number, end: number): MarketContext {
  const rows = db()
    .prepare(`SELECT coin_id, sampled_at, usd FROM prices WHERE coin_id IN ('solana','bitcoin') AND sampled_at >= ? AND sampled_at < ?`)
    .all(new Date(start - 2 * 3600_000).toISOString(), new Date(end).toISOString()) as any[];
  const series: Record<string, Array<[number, number]>> = { solana: [], bitcoin: [] };
  for (const r of rows) if (r.usd) series[r.coin_id].push([Date.parse(r.sampled_at), r.usd]);
  return marketContextFrom(series);
}

/** Time range covered by stored ticker samples for a coin. */
export function dataRange(coinId: string): { first: string | null; last: string | null; runs: number } {
  const r = db().prepare(`SELECT min(sampled_at) first, max(sampled_at) last, count(DISTINCT fetch_id) runs FROM tickers WHERE coin_id = ?`).get(coinId) as any;
  return r;
}
