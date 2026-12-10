/**
 * Thin CoinGecko client. Every response is returned with the exact URL (key
 * stripped), fetch time and a sha256 of the body, so stored figures can be
 * traced back to the raw response that produced them.
 */
import { createHash } from "node:crypto";
import "./env.ts";

export type Plan = "public" | "demo" | "pro";

export interface RawResponse<T = unknown> {
  url: string;
  fetchedAt: string;
  status: number;
  sha256: string;
  body: string;
  json: T;
}

/** Set when CoinGecko tells us the key belongs to the other root URL (error 10010 / 10011). */
let detectedPlan: Plan | undefined;

export function plan(): Plan {
  if (!process.env.COINGECKO_API_KEY) return "public";
  if (detectedPlan) return detectedPlan;
  // COINGECKO_BASE_URL (a pro-api. host means a Pro/Analyst key) wins; COINGECKO_PLAN is the fallback.
  const host = (() => { try { return new URL(process.env.COINGECKO_BASE_URL ?? "").host; } catch { return ""; } })();
  if (host) return host.startsWith("pro-api.") ? "pro" : "demo";
  return process.env.COINGECKO_PLAN === "pro" ? "pro" : "demo";
}

/** If the body says the key is for the other plan, switch and report true (caller retries). */
function switchPlanFromError(body: string): boolean {
  if (plan() === "demo" && /"error_code":\s*10010/.test(body)) { detectedPlan = "pro"; return true; }
  if (plan() === "pro" && /"error_code":\s*10011/.test(body)) { detectedPlan = "demo"; return true; }
  return false;
}

function base(): string {
  return plan() === "pro" ? "https://pro-api.coingecko.com/api/v3" : "https://api.coingecko.com/api/v3";
}

/** Onchain (GeckoTerminal) data: via CoinGecko /onchain with a key, else the public GeckoTerminal API. */
function onchainBase(): string {
  return plan() === "public" ? "https://api.geckoterminal.com/api/v2" : `${base()}/onchain`;
}

function headers(): Record<string, string> {
  const h: Record<string, string> = { accept: "application/json", "user-agent": "kept-sla-agent/0.1" };
  const key = process.env.COINGECKO_API_KEY;
  if (key) h[plan() === "pro" ? "x-cg-pro-api-key" : "x-cg-demo-api-key"] = key;
  return h;
}

/** Minimum spacing between calls on each host, by plan. */
const SPACING_MS: Record<Plan, number> = { public: 13_000, demo: 2_100, pro: 150 };
const GT_PUBLIC_SPACING_MS = 2_100;
const lastCall = new Map<string, number>();

async function pace(host: string, ms: number) {
  const wait = (lastCall.get(host) ?? 0) + ms - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastCall.set(host, Date.now());
}

export class HttpError extends Error {
  constructor(public status: number, public url: string, body: string) {
    super(`HTTP ${status} for ${url}: ${body.slice(0, 200)}`);
  }
}

/** Rebuild a CoinGecko URL for the current plan's root. */
function reroot(u: string): string {
  return u.replace(/^https:\/\/(pro-)?api\.coingecko\.com\/api\/v3/, base());
}

async function get<T>(url: string, retries = 3): Promise<RawResponse<T>> {
  let fullUrl = url;
  for (let attempt = 0; ; attempt++) {
    const host = new URL(fullUrl).host;
    const spacing = host === "api.geckoterminal.com" ? GT_PUBLIC_SPACING_MS : SPACING_MS[plan()];
    await pace(host, spacing);
    const res = await fetch(fullUrl, { headers: { ...headers(), ...(host === "api.geckoterminal.com" ? { accept: "application/json;version=20230302" } : {}) }, signal: AbortSignal.timeout(30_000) });
    const body = await res.text();
    if (res.ok) {
      return {
        url: fullUrl,
        fetchedAt: new Date().toISOString(),
        status: res.status,
        sha256: createHash("sha256").update(body).digest("hex"),
        body,
        json: JSON.parse(body) as T,
      };
    }
    if (res.status >= 400 && res.status < 500 && host.endsWith("coingecko.com") && switchPlanFromError(body) && attempt < retries) {
      fullUrl = reroot(fullUrl);
      continue;
    }
    if ((res.status === 429 || res.status >= 500) && attempt < retries) {
      await new Promise((r) => setTimeout(r, 20_000 * (attempt + 1)));
      continue;
    }
    throw new HttpError(res.status, fullUrl, body);
  }
}

const qs = (p: Record<string, string | number | boolean | undefined>) =>
  Object.entries(p)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
    .join("&");

// ---- Endpoint wrappers ---------------------------------------------------

export interface CgTicker {
  base: string;
  target: string;
  market: { name: string; identifier: string; has_trading_incentive?: boolean };
  last: number | null;
  volume: number | null;
  converted_last?: { usd?: number };
  converted_volume?: { usd?: number };
  bid_ask_spread_percentage: number | null;
  cost_to_move_up_usd?: number | null;
  cost_to_move_down_usd?: number | null;
  trust_score: string | null;
  timestamp: string | null;
  last_traded_at: string | null;
  last_fetch_at: string | null;
  is_anomaly: boolean;
  is_stale: boolean;
  trade_url: string | null;
  target_coin_id?: string;
}

export const coinTickers = (coinId: string, page = 1) =>
  get<{ name: string; tickers: CgTicker[] }>(
    `${base()}/coins/${coinId}/tickers?${qs({ depth: true, order: "volume_desc", page, include_exchange_logo: false })}`,
  );

export const simplePrice = (ids: string[]) =>
  get<Record<string, { usd: number; usd_24h_change?: number; usd_24h_vol?: number }>>(
    `${base()}/simple/price?${qs({ ids: ids.join(","), vs_currencies: "usd", include_24hr_change: true, include_24hr_vol: true, include_last_updated_at: true })}`,
  );

export const exchange = (id: string) => get<Record<string, unknown>>(`${base()}/exchanges/${id}`);

export const marketChart = (coinId: string, days = 2) =>
  get<{ prices: [number, number][]; total_volumes: [number, number][] }>(`${base()}/coins/${coinId}/market_chart?${qs({ vs_currency: "usd", days })}`);

export const news = (coinId: string) => get<unknown>(`${base()}/news?${qs({ coin_id: coinId })}`);

export const tokenPools = (mint: string, page = 1) =>
  get<{ data: Array<{ id: string; attributes: Record<string, any>; relationships?: Record<string, any> }> }>(
    `${onchainBase()}/networks/solana/tokens/${mint}/pools?${qs({ page, include: "dex" })}`,
  );

export const poolTrades = (pool: string) =>
  get<{ data: Array<{ attributes: Record<string, any> }> }>(`${onchainBase()}/networks/solana/pools/${pool}/trades`);

/** Analyst plan: token transfers out of / into a Solana wallet. */
export const walletTransfers = (addr: string, mint: string, direction?: "in" | "out") =>
  get<{ data: Array<{ id: string; attributes: Record<string, any> }> }>(
    `${onchainBase()}/networks/solana/wallets/${addr}/transfers?${qs(direction ? { token: mint, direction } : { token: mint })}`,
  );

/** Analyst plan: every token a wallet holds, with balances. */
export const walletBalances = (addr: string) =>
  get<{ data: { attributes: { balances: Array<{ address: string; balance: string; symbol?: string }> } } }>(
    `${onchainBase()}/wallets/${addr}/balances?${qs({ networks: "solana" })}`,
  );

/** URL without any key, for citing in reports. */
export const redact = (u: string) => u.replace(/([?&](x_cg_[a-z]+_api_key)=)[^&]+/g, "$1REDACTED");
