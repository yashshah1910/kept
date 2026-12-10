/**
 * The "standard mandate" behind the public league table: one set of illustrative
 * terms applied to every token Kept samples, so tokens can be compared.
 * Venues are the token's main pair on large centralised exchanges plus its
 * busiest Solana DEX pool, chosen from the latest stored sample.
 */
import { db } from "../store.ts";
import type { TokenCfg } from "../config.ts";
import type { Mandate, VenueObligation } from "./types.ts";

export const TIER1 = ["binance", "okex", "bybit_spot", "gate", "kucoin", "gdax", "kraken", "bitget", "mxc", "htx"];
const QUOTES = ["USDT", "USD", "USDC"];
export const DEXES = ["orca", "raydium", "raydium-clmm", "meteora", "meteora-dlmm-pro"];

export function standardMandate(t: TokenCfg): Mandate | null {
  const last = db().prepare(`SELECT max(fetch_id) f FROM tickers WHERE coin_id = ?`).get(t.coin_id) as any;
  if (!last?.f) return null;
  // All pages of the coin's latest run, not just the last page fetched.
  const rows = db().prepare(`SELECT venue, exchange, pair, is_dex, volume_usd FROM tickers
    WHERE fetch_id IN (SELECT id FROM fetches WHERE coin_id = ? AND kind LIKE 'tickers_%' AND run_id = (SELECT run_id FROM fetches WHERE id = ?))
    AND venue NOT LIKE '%#%' ORDER BY volume_usd DESC`).all(t.coin_id, last.f) as any[];
  const venues: VenueObligation[] = [];
  for (const ex of TIER1) {
    const r = rows.find((x) => x.exchange === ex && !x.is_dex && QUOTES.includes(x.pair.split("/")[1]));
    if (r) venues.push({ venue: r.venue, max_spread_bps: 50, min_depth_2pct_usd: 10_000, weight: 1 });
  }
  const dex = rows.find((x) => x.is_dex && DEXES.includes(x.exchange) && ["USDC", "SOL"].includes(x.pair.split("/")[1]));
  if (dex) venues.push({ venue: dex.venue, max_spread_bps: 100, min_depth_2pct_usd: 5_000, weight: 2 });
  if (!venues.length) return null;
  return {
    id: `standard-${t.coin_id}`,
    name: `${t.symbol} standard mandate (illustrative)`,
    illustrative: true,
    coin_id: t.coin_id,
    symbol: t.symbol,
    mint: t.mint,
    sample_interval_min: 5,
    venues,
    uptime_target: 0.95,
    max_outage_min: 120,
    freshness_max_min: 30,
    incident_min_minutes: 30,
    excuses: { market_move_pct_1h: 5, stale_is_excused: false },
    payout: { retainer_usdc: 1000, full_at: 0.95, zero_at: 0.8, outage_penalty: 0.02, min_coverage: 0.9, default_fraction: 0.5 },
    wash_ratio: 100,
  };
}
