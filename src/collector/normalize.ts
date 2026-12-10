import type { CgTicker } from "../cg.ts";

/** Readable names for common quote assets on Solana DEX tickers (CoinGecko reports mints there). */
const QUOTE_SYMBOLS: Record<string, string> = {
  "usd-coin": "USDC",
  tether: "USDT",
  solana: "SOL",
  "wrapped-solana": "SOL",
  "jito-staked-sol": "JitoSOL",
  "jupiter-staked-sol": "JupSOL",
  "msol": "mSOL",
  "marinade-staked-sol": "mSOL",
  "binance-staked-sol": "BNSOL",
};

const looksLikeMint = (s: string) => s.length >= 32 && /^[1-9A-HJ-NP-Za-km-z]+$/i.test(s);

export interface TickerRow {
  venue: string;
  exchange: string;
  exchange_name: string;
  pair: string;
  is_dex: number;
  price_usd: number | null;
  volume_usd: number | null;
  spread_pct: number | null;
  depth_up_usd: number | null;
  depth_down_usd: number | null;
  is_stale: number;
  is_anomaly: number;
  last_traded_at: string | null;
  last_fetch_at: string | null;
  trust_score: string | null;
  rank: number;
}

/**
 * Normalise one tickers page. Venue id is `exchange:BASE/QUOTE`; when an exchange
 * lists the same pair more than once (several DEX pools), later ones get `#2`, `#3`
 * in CoinGecko's volume order, so `#1` (no suffix) is always the deepest-volume pool.
 */
export function normalizeTickers(symbol: string, tickers: CgTicker[], offset = 0, seen = new Map<string, number>()): TickerRow[] {
  return tickers.map((t, i) => {
    const isDex = looksLikeMint(t.base) || looksLikeMint(t.target);
    const base = looksLikeMint(t.base) ? symbol : t.base;
    const quote = looksLikeMint(t.target)
      ? (QUOTE_SYMBOLS[t.target_coin_id ?? ""] ?? (t.target_coin_id || t.target.slice(0, 4) + "…"))
      : t.target;
    const pair = `${base}/${quote}`;
    const key = `${t.market.identifier}:${pair}`;
    const n = (seen.get(key) ?? 0) + 1;
    seen.set(key, n);
    return {
      venue: n === 1 ? key : `${key}#${n}`,
      exchange: t.market.identifier,
      exchange_name: t.market.name,
      pair,
      is_dex: isDex ? 1 : 0,
      price_usd: t.converted_last?.usd ?? null,
      volume_usd: t.converted_volume?.usd ?? null,
      spread_pct: t.bid_ask_spread_percentage ?? null,
      depth_up_usd: t.cost_to_move_up_usd ?? null,
      depth_down_usd: t.cost_to_move_down_usd ?? null,
      is_stale: t.is_stale ? 1 : 0,
      is_anomaly: t.is_anomaly ? 1 : 0,
      last_traded_at: t.last_traded_at,
      last_fetch_at: t.last_fetch_at,
      trust_score: t.trust_score,
      rank: offset + i + 1,
    };
  });
}
