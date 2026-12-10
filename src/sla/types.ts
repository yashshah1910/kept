/** Contract terms for one market-making engagement. Loaded from config/mandates/*.yaml. */
export interface VenueObligation {
  /** Venue id as Kept stores it, e.g. "binance:KMNO/USDT" or "orca:KMNO/USDC". */
  venue: string;
  max_spread_bps: number;
  /** Minimum cost to move price 2% in USD, required on BOTH sides (up and down). */
  min_depth_2pct_usd: number;
  /** Weight in the blended uptime. Default 1. */
  weight?: number;
  /**
   * DEX venues only: the pool address this obligation is about. CoinGecko tickers carry no pool address and
   * name duplicate pools by volume rank (#2, #3), so without this the venue follows whichever pool is busiest.
   */
  pool?: string;
}

export interface Mandate {
  id: string;
  name: string;
  /** Always true for the demo: illustrative terms applied to real venue data, not a real contract. */
  illustrative: boolean;
  coin_id: string;
  symbol: string;
  mint: string;
  sample_interval_min: number;
  /** Settlement period length in hours, aligned to UTC midnight (24 = daily). Default 24. */
  settlement_period_hours?: number;
  venues: VenueObligation[];
  uptime_target: number;
  /** Longest single outage allowed, minutes. */
  max_outage_min: number;
  /** A sample older than this (sampled_at - last_fetch_at) is not evidence either way. */
  freshness_max_min: number;
  /** Breaches lasting at least this long open an incident for the investigator. */
  incident_min_minutes: number;
  excuses: {
    /** Excuse a slot when SOL or BTC moved at least this much (abs %) over the previous hour. */
    market_move_pct_1h?: number;
    /** Treat CoinGecko is_stale venue data as excused (true) or as missing evidence (false). */
    stale_is_excused?: boolean;
  };
  payout: {
    retainer_usdc: number;
    /** Uptime at or above which the full retainer is payable. */
    full_at: number;
    /** Uptime at or below which nothing is payable. Linear in between. */
    zero_at: number;
    /** Fraction of the retainer deducted per outage longer than max_outage_min. */
    outage_penalty?: number;
    /** Below this evidence coverage the period pays default_fraction and is flagged. */
    min_coverage: number;
    default_fraction: number;
  };
  /** Volume-to-depth ratio above which a venue is flagged as wash-like. */
  wash_ratio?: number;
  /** Tokens lent to the MM. Balances and transfers of these wallets are watched every run. */
  loan?: {
    wallets: string[];
    loaned_amount: number;
    floor_fraction: number;
    allowlist: string[];
    /** Outflows at least this share of the loan, to an address off the allowlist, raise an alert. Default 0.01. */
    large_transfer_fraction?: number;
    /** Shown with the figures: what these wallets are. */
    note?: string;
  };
  /** agent: the key allowed to initiate proposals and publish evidence-chain heads. */
  squads?: { cluster: "devnet"; multisig: string; vault_index: number; payee: string; usdc_mint: string; agent?: string };
}

/** One venue observation from one CoinGecko tickers response. */
export interface Sample {
  venue: string;
  sampled_at: string; // ISO
  spread_pct: number | null;
  depth_up_usd: number | null;
  depth_down_usd: number | null;
  volume_usd: number | null;
  is_stale: boolean;
  last_fetch_at: string | null;
  fetch_id?: number;
  /** Solana DEX pool rather than an exchange order book. */
  is_dex?: boolean;
  /** 1-based position in CoinGecko's tickers list for that run (all pages), to find it in the raw response. */
  rank?: number;
  /** For a venue pinned to a pool: the pool address and the pools fetch of the same run that identified it. */
  pool?: string;
  pool_fetch_id?: number;
  /** A ticker for the pinned venue's exchange and pair whose pool could not be identified in this run: no data, not absence. */
  unidentified?: boolean;
}

export type SlotStatus = "ok" | "breach" | "excused" | "no_data";

export interface SlotResult {
  slot: string; // ISO start of slot
  status: SlotStatus;
  /** Machine-readable reasons, e.g. "spread 1.94% > 0.50%", "depth_down $3 < $25,000". */
  reasons: string[];
  sample?: Sample;
}

export interface Outage { venue: string; start: string; end: string; minutes: number; slots: number }

export interface VenueScore {
  venue: string;
  weight: number;
  slots: SlotResult[];
  counts: Record<SlotStatus, number>;
  /** ok / (ok + breach). Null when nothing was scorable. */
  uptime: number | null;
  /** No-data slots while Kept's collector was sampling the token. */
  dark_slots?: number;
  /** (ok + breach + excused) / all slots. */
  coverage: number;
  outages: Outage[];
  longest_outage_min: number;
  median_spread_pct: number | null;
  median_min_depth_usd: number | null;
  wash_flag: boolean;
}

export interface PeriodScore {
  mandate_id: string;
  start: string;
  end: string;
  venues: VenueScore[];
  uptime: number | null;
  coverage: number;
  /** Share of the period's slots in which Kept's collector stored data for this token. */
  monitor_coverage?: number;
  outages_over_limit: Outage[];
  payout: Payout;
}

export interface Payout {
  retainer_usdc: number;
  fraction: number;
  /** Integer micro-USDC (6 decimals) to avoid float drift. */
  payable_micro: bigint;
  withheld_micro: bigint;
  basis: "uptime" | "insufficient_evidence";
  lines: string[];
}
