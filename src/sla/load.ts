/** Read stored samples for a mandate's venues out of SQLite. */
import type { InventorySample, TransferRow } from "./inventory.ts";
import { db } from "../store.ts";
import { marketContextFrom, type MarketContext } from "./score.ts";
import type { Mandate, Sample } from "./types.ts";

/** SQL filter for one mandate venue: a pinned pool by address, otherwise by venue id. */
export function venueFilter(m: Mandate, venue: string): { sql: string; arg: string } {
  const pool = m.venues.find((v) => v.venue === venue)?.pool;
  return pool ? { sql: "pool = ?", arg: pool } : { sql: "venue = ?", arg: venue };
}

export function loadSamples(m: Mandate, start: number, end: number): Map<string, Sample[]> {
  const rows = db()
    .prepare(`SELECT venue, sampled_at, spread_pct, depth_up_usd, depth_down_usd, volume_usd, is_stale, last_fetch_at, fetch_id, is_dex, pool, rank,
                CASE WHEN pool IS NULL THEN NULL ELSE (SELECT f2.id FROM fetches f2 WHERE f2.kind = 'pools' AND f2.coin_id = tickers.coin_id
                  AND f2.run_id = (SELECT f1.run_id FROM fetches f1 WHERE f1.id = tickers.fetch_id) LIMIT 1) END AS pool_fetch_id
              FROM tickers WHERE coin_id = ? AND sampled_at >= ? AND sampled_at < ? ORDER BY sampled_at`)
    .all(m.coin_id, new Date(start).toISOString(), new Date(end).toISOString()) as any[];
  // A venue pinned to a pool takes that pool's rows whatever rank suffix CoinGecko's order gave them.
  const byPool = new Map(m.venues.filter((v) => v.pool).map((v) => [v.pool!, v.venue]));
  const byName = new Set(m.venues.filter((v) => !v.pool).map((v) => v.venue));
  const out = new Map<string, Sample[]>();
  for (const r of rows) {
    const venue = r.pool && byPool.has(r.pool) ? byPool.get(r.pool)! : byName.has(r.venue) ? r.venue : null;
    if (!venue) continue;
    const { pool, pool_fetch_id, ...rest } = r;
    const s: Sample = { ...rest, venue, is_stale: !!r.is_stale, is_dex: !!r.is_dex };
    // Pinned venues keep the pool and the pools response that matched it, so verify can re-check the pin.
    if (pool && byPool.has(pool)) Object.assign(s, { pool, ...(pool_fetch_id ? { pool_fetch_id } : {}) });
    (out.get(venue) ?? out.set(venue, []).get(venue)!).push(s);
  }
  return out;
}

/** SOL and BTC prices behind the market-move excuse, from 2h before the period (for the 1h look-back). */
export type PricePoint = [coin: string, at: string, usd: number, fetchId?: number];

export function loadContextPrices(start: number, end: number): PricePoint[] {
  const rows = db()
    .prepare(`SELECT coin_id, sampled_at, usd, fetch_id FROM prices WHERE coin_id IN ('solana','bitcoin') AND sampled_at >= ? AND sampled_at < ? ORDER BY sampled_at`)
    .all(new Date(start - 2 * 3600_000).toISOString(), new Date(end).toISOString()) as any[];
  return rows.filter((r) => r.usd).map((r) => [r.coin_id, r.sampled_at, r.usd, r.fetch_id]);
}

export function contextFromPrices(prices: PricePoint[]): MarketContext {
  const series: Record<string, Array<[number, number]>> = { solana: [], bitcoin: [] };
  for (const [coin, at, usd] of prices) (series[coin] ??= []).push([Date.parse(at), usd]);
  return marketContextFrom(series);
}

export function loadMarketContext(start: number, end: number): MarketContext {
  return contextFromPrices(loadContextPrices(start, end));
}

/** Slot starts in which the collector stored a ticker response for this coin (the monitor was up). */
export function monitorSlots(coinId: string, start: number, end: number, intervalMin: number): Set<number> {
  return new Set(monitorFetches(coinId, start, end, intervalMin).map((r) => r.slot));
}

/** The first-page tickers fetches that make a slot count as "Kept was sampling", for the report's evidence. */
export function monitorFetches(coinId: string, start: number, end: number, intervalMin: number): Array<{ id: number; slot: number }> {
  const rows = db()
    .prepare(`SELECT id, fetched_at FROM fetches WHERE coin_id = ? AND kind = 'tickers_p1' AND status = 200 AND fetched_at >= ? AND fetched_at < ?`)
    .all(coinId, new Date(start).toISOString(), new Date(end).toISOString()) as any[];
  const step = intervalMin * 60_000;
  return rows.map((r) => ({ id: r.id, slot: Math.floor(Date.parse(r.fetched_at) / step) * step }));
}

/** Time range covered by stored ticker samples for a coin. */
export function dataRange(coinId: string): { first: string | null; last: string | null; runs: number } {
  const r = db().prepare(`SELECT min(sampled_at) first, max(sampled_at) last, count(DISTINCT fetch_id) runs FROM tickers WHERE coin_id = ?`).get(coinId) as any;
  return r;
}

/** Loan-wallet balances and transfers stored by the collector for a mandate. */
export function loadInventory(m: Mandate, start: number, end: number): { samples: InventorySample[]; transfers: TransferRow[] } {
  const a = new Date(start).toISOString(), b = new Date(end).toISOString();
  const samples = db()
    .prepare(`SELECT sampled_at, wallet, balance, source, fetch_id FROM inventory WHERE mandate_id = ? AND sampled_at >= ? AND sampled_at < ? ORDER BY sampled_at`)
    .all(m.id, a, b) as unknown as InventorySample[];
  const transfers = db()
    .prepare(`SELECT id, tx_hash, block_ts, wallet, direction, amount, counterparty FROM transfers WHERE mandate_id = ? AND block_ts >= ? AND block_ts < ? ORDER BY block_ts`)
    .all(m.id, a, b) as unknown as TransferRow[];
  return { samples, transfers };
}
