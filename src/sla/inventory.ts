/**
 * Inventory watch: the tokens a project lent its market maker.
 *
 * Three checks, all pure functions of stored samples:
 *  - floor: the summed balance of the loan wallets must stay at or above loaned_amount * floor_fraction;
 *  - large transfers: an outflow of at least large_transfer_fraction of the loan to an address that is
 *    not on the allowlist (for example an undeclared CEX deposit address);
 *  - coverage: how many sample slots had a balance for every wallet.
 */
import type { Mandate } from "./types.ts";
import { slotGrid, slotStart } from "./score.ts";

export type Loan = NonNullable<Mandate["loan"]>;

export interface InventorySample { sampled_at: string; wallet: string; balance: number | null; source: string; fetch_id: number | null }
export interface TransferRow { id: string; tx_hash: string | null; block_ts: string; wallet: string; direction: "in" | "out"; amount: number; counterparty: string | null }

export interface InventoryAlert {
  kind: "below_floor" | "unlisted_transfer";
  at: string;
  /** Tokens: the balance for below_floor, the amount moved for unlisted_transfer. */
  amount: number;
  wallet?: string;
  counterparty?: string | null;
  tx_hash?: string | null;
}

export interface InventoryScore {
  wallets: string[];
  loaned: number;
  floor: number;
  slots: number;
  /** Slots with a balance for every wallet. */
  covered: number;
  last_total: number | null;
  last_at: string | null;
  min_total: number | null;
  min_at: string | null;
  /** last_total / loaned. */
  held_fraction: number | null;
  below_floor_slots: number;
  outflow_total: number;
  inflow_total: number;
  alerts: InventoryAlert[];
  /** Per covered slot: summed balance, for charts. */
  series: Array<{ t: string; total: number }>;
}

const lc = (s: string) => s.toLowerCase();

/**
 * A wallet's balance of `mint` from a CoinGecko wallet-balances response. A token absent from the list is a
 * zero balance; a listed token with no usable figure is not evidence (null). Shared by the collector and verify.
 */
export function balanceOf(json: any, mint: string): number | null {
  const hit: any = (json?.data?.attributes?.balances ?? []).find((b: any) => b.address === mint);
  if (!hit) return 0;
  let bal = hit.balance == null || hit.balance === "" ? NaN : Number(hit.balance);
  if (!Number.isFinite(bal)) bal = hit.balance_raw != null && hit.decimals != null ? Number(hit.balance_raw) / 10 ** Number(hit.decimals) : NaN;
  return Number.isFinite(bal) ? bal : null;
}

/** A wallet's transfers of `mint` from a CoinGecko wallet-transfers response. Shared by the collector and verify. */
export function transfersOf(json: any, wallet: string, mint: string, mandateId: string): TransferRow[] {
  const out: TransferRow[] = [];
  for (const t of json?.data ?? []) {
    const a = t.attributes ?? {};
    if (a.token_address && a.token_address !== mint) continue;
    const direction = a.direction === "in" ? "in" : "out";
    out.push({ id: `${mandateId}:${t.id}`, tx_hash: a.tx_hash ?? null, block_ts: a.block_timestamp, wallet, direction, amount: Number(a.amount), counterparty: (direction === "out" ? a.to_address : a.from_address) ?? null });
  }
  return out;
}

export function scoreInventory(
  loan: Loan,
  samples: InventorySample[],
  transfers: TransferRow[],
  start: number,
  end: number,
  intervalMin: number,
): InventoryScore {
  const wallets = loan.wallets;
  const floor = loan.loaned_amount * loan.floor_fraction;
  const grid = slotGrid(start, end, intervalMin);

  // Latest balance per wallet per slot.
  const bySlot = new Map<number, Map<string, InventorySample>>();
  for (const s of samples) {
    if (s.balance === null || !wallets.includes(s.wallet)) continue;
    const t = Date.parse(s.sampled_at);
    if (t < start || t >= end) continue;
    const k = slotStart(t, intervalMin);
    const m = bySlot.get(k) ?? new Map();
    const prev = m.get(s.wallet);
    if (!prev || prev.sampled_at < s.sampled_at) m.set(s.wallet, s);
    bySlot.set(k, m);
  }

  const series: InventoryScore["series"] = [];
  const alerts: InventoryAlert[] = [];
  let below = 0;
  let min: { total: number; at: string } | null = null;
  let wasBelow = false;
  for (const k of grid) {
    const m = bySlot.get(k);
    if (!m || m.size < wallets.length) continue;
    const total = [...m.values()].reduce((a, s) => a + (s.balance ?? 0), 0);
    const at = new Date(k).toISOString();
    series.push({ t: at, total });
    if (!min || total < min.total) min = { total, at };
    const isBelow = total < floor;
    if (isBelow) {
      below++;
      // One alert per dip, at the slot it starts.
      if (!wasBelow) alerts.push({ kind: "below_floor", at, amount: total });
    }
    wasBelow = isBelow;
  }

  const allow = new Set([...loan.allowlist, ...wallets].map(lc));
  const threshold = loan.loaned_amount * (loan.large_transfer_fraction ?? 0.01);
  let outflow = 0, inflow = 0;
  for (const tr of transfers) {
    const t = Date.parse(tr.block_ts);
    if (t < start || t >= end || !wallets.includes(tr.wallet)) continue;
    // Moves between the loan wallets themselves are neither inflow nor outflow.
    if (tr.counterparty && wallets.map(lc).includes(lc(tr.counterparty))) continue;
    if (tr.direction === "out") outflow += tr.amount;
    else inflow += tr.amount;
    if (tr.direction === "out" && tr.amount >= threshold && !(tr.counterparty && allow.has(lc(tr.counterparty))))
      alerts.push({ kind: "unlisted_transfer", at: tr.block_ts, amount: tr.amount, wallet: tr.wallet, counterparty: tr.counterparty, tx_hash: tr.tx_hash });
  }
  alerts.sort((a, b) => a.at.localeCompare(b.at));

  const last = series.at(-1) ?? null;
  return {
    wallets, loaned: loan.loaned_amount, floor, slots: grid.length, covered: series.length,
    last_total: last?.total ?? null, last_at: last?.t ?? null,
    min_total: min?.total ?? null, min_at: min?.at ?? null,
    held_fraction: last && loan.loaned_amount > 0 ? last.total / loan.loaned_amount : null,
    below_floor_slots: below, outflow_total: outflow, inflow_total: inflow, alerts, series,
  };
}

/** Short address for display: first 4 and last 4 characters. */
export const shortAddr = (a: string | null | undefined) => (a ? `${a.slice(0, 4)}…${a.slice(-4)}` : "unknown");
