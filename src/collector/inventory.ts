/**
 * Inventory collection for every mandate with loan wallets.
 * Analyst/Pro plan: CoinGecko wallet balances + outgoing transfers (Solana wallet endpoints).
 * Other plans: Solana RPC getTokenAccountsByOwner for balances only (SOLANA_RPC_URL, read-only).
 */
import * as cg from "../cg.ts";
import { db, saveRaw, tx } from "../store.ts";
import { listMandates, loadMandate } from "../sla/mandate.ts";
import type { Mandate } from "../sla/types.ts";

const DEFAULT_RPC = "https://api.mainnet-beta.solana.com";

async function rpcBalance(wallet: string, mint: string): Promise<number> {
  const url = process.env.SOLANA_RPC_URL || DEFAULT_RPC;
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getTokenAccountsByOwner", params: [wallet, { mint }, { encoding: "jsonParsed" }] }),
  });
  // Never echo the RPC URL: it may carry a key.
  if (!res.ok) throw new Error(`rpc HTTP ${res.status}`);
  const j: any = await res.json();
  if (j.error) throw new Error(`rpc ${j.error.message ?? "error"}`);
  return (j.result?.value ?? []).reduce((a: number, v: any) => a + Number(v.account.data.parsed.info.tokenAmount.uiAmountString ?? 0), 0);
}

async function collectMandate(runId: number, m: Mandate, errors: string[]): Promise<number> {
  const d = db();
  let n = 0;
  for (const wallet of m.loan!.wallets) {
    try {
      if (cg.plan() === "pro") {
        const r = await cg.walletBalances(wallet);
        const hit: any = (r.json.data?.attributes?.balances ?? []).find((b) => b.address === m.mint);
        // Token absent from the list means a zero balance. A listed token with no usable balance is not evidence: store null.
        let bal: number | null = !hit ? 0 : hit.balance == null || hit.balance === "" ? NaN : Number(hit.balance);
        if (hit && !Number.isFinite(bal)) bal = hit.balance_raw != null && hit.decimals != null ? Number(hit.balance_raw) / 10 ** Number(hit.decimals) : null;
        if (bal !== null && !Number.isFinite(bal)) bal = null;
        tx(() => {
          const fid = saveRaw(runId, "wallet_balances", m.coin_id, r, 1);
          d.prepare(`INSERT INTO inventory(fetch_id, sampled_at, mandate_id, wallet, mint, balance, source) VALUES (?,?,?,?,?,?,?)`)
            .run(fid, r.fetchedAt, m.id, wallet, m.mint, bal, "coingecko");
        });
      } else {
        const bal = await rpcBalance(wallet, m.mint);
        d.prepare(`INSERT INTO inventory(fetch_id, sampled_at, mandate_id, wallet, mint, balance, source) VALUES (?,?,?,?,?,?,?)`)
          .run(null, new Date().toISOString(), m.id, wallet, m.mint, bal, "rpc");
      }
      n++;
    } catch (e) {
      errors.push(`inventory ${m.id} balance: ${(e as Error).message}`);
    }
    if (cg.plan() !== "pro") continue;
    try {
      const r = await cg.walletTransfers(wallet, m.mint, "out");
      const rows = r.json.data ?? [];
      tx(() => {
        const fid = saveRaw(runId, "wallet_transfers", m.coin_id, r, rows.length);
        const ins = d.prepare(`INSERT OR IGNORE INTO transfers(id, fetch_id, mandate_id, wallet, mint, tx_hash, block_ts, direction, amount, counterparty)
          VALUES (?,?,?,?,?,?,?,?,?,?)`);
        for (const t of rows) {
          const a = t.attributes ?? {};
          if (a.token_address && a.token_address !== m.mint) continue;
          const dir = a.direction === "in" ? "in" : "out";
          const counterparty = dir === "out" ? (a.to_address ?? null) : (a.from_address ?? null);
          ins.run(`${m.id}:${t.id}`, fid, m.id, wallet, m.mint, a.tx_hash ?? null, a.block_timestamp, dir, Number(a.amount), counterparty);
        }
      });
    } catch (e) {
      errors.push(`inventory ${m.id} transfers: ${(e as Error).message}`);
    }
  }
  return n;
}

/** Returns the number of wallet balances stored. */
export async function collectInventory(runId: number, errors: string[]): Promise<number> {
  let n = 0;
  for (const id of listMandates()) {
    let m: Mandate;
    try {
      m = loadMandate(id);
    } catch (e) {
      errors.push(`mandate ${id}: ${(e as Error).message.split("\n")[0]}`);
      continue;
    }
    if (m.loan?.wallets?.length) n += await collectMandate(runId, m, errors);
  }
  return n;
}
