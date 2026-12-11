/**
 * Collector. One run = one sample of every configured token:
 *   - /coins/{id}/tickers?depth=true  (spread and ±2% depth per CEX and Solana DEX venue)
 *   - /onchain/networks/solana/tokens/{mint}/pools  (reserves, volume, buyers/sellers)
 *   - /simple/price for all tokens plus SOL and BTC (market context for excuses)
 * Raw bodies are stored gzipped with their URL, time and sha256.
 *
 *   npm run collect          one run (for launchd / cron)
 *   npm run collect:loop     run every 5 minutes, aligned to the clock
 */
import { collectInventory } from "./inventory.ts";
import { existsSync, readFileSync, writeFileSync, unlinkSync, appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "../env.ts";
import { loadTokens } from "../config.ts";
import * as cg from "../cg.ts";
import { db, saveRaw, tx } from "../store.ts";
import { matchPools, normalizeTickers } from "./normalize.ts";
import { backfillPools } from "./backfill.ts";
import { extendAnchors } from "../anchor.ts";

const INTERVAL_MS = 5 * 60_000;
mkdirSync(DATA_DIR, { recursive: true });
const LOG = join(DATA_DIR, "collector.log");
const LOCK = join(DATA_DIR, "collector.lock");

function log(msg: string) {
  const line = `${new Date().toISOString()} ${msg}`;
  console.log(line);
  appendFileSync(LOG, line + "\n");
}

function takeLock(): boolean {
  if (existsSync(LOCK)) {
    const pid = Number(readFileSync(LOCK, "utf8"));
    try {
      process.kill(pid, 0);
      if (pid !== process.pid) return false;
    } catch {
      /* stale lock */
    }
  }
  writeFileSync(LOCK, String(process.pid));
  return true;
}

export async function runOnce(): Promise<{ ok: boolean; errors: string[] }> {
  const d = db();
  const tokens = loadTokens();
  const startedAt = new Date().toISOString();
  const runId = Number(d.prepare(`INSERT INTO runs(started_at, plan) VALUES (?, ?)`).run(startedAt, cg.plan()).lastInsertRowid);
  const errors: string[] = [];
  let nTickers = 0, nPools = 0;

  // Market context first: one call.
  try {
    const r = await cg.simplePrice([...tokens.map((t) => t.coin_id), "solana", "bitcoin"]);
    tx(() => {
      const fid = saveRaw(runId, "simple_price", null, r, Object.keys(r.json).length);
      const ins = d.prepare(`INSERT INTO prices(fetch_id, sampled_at, coin_id, usd, change_24h, vol_24h) VALUES (?,?,?,?,?,?)`);
      for (const [id, v] of Object.entries(r.json)) ins.run(fid, r.fetchedAt, id, v.usd ?? null, v.usd_24h_change ?? null, v.usd_24h_vol ?? null);
    });
  } catch (e) {
    errors.push(`simple_price: ${(e as Error).message}`);
  }

  for (const t of tokens) {
    // CEX + DEX tickers with depth.
    const tickerFids: number[] = [];
    try {
      const seen = new Map<string, number>();
      const maxPages = cg.plan() === "pro" ? 3 : 1;
      for (let page = 1; page <= maxPages; page++) {
        const r = await cg.coinTickers(t.coin_id, page);
        const rows = normalizeTickers(t.symbol, r.json.tickers ?? [], (page - 1) * 100, seen);
        tx(() => {
          const fid = saveRaw(runId, `tickers_p${page}`, t.coin_id, r, rows.length);
          tickerFids.push(fid);
          const ins = d.prepare(`INSERT INTO tickers(fetch_id, coin_id, sampled_at, venue, exchange, exchange_name, pair, is_dex,
            price_usd, volume_usd, spread_pct, depth_up_usd, depth_down_usd, is_stale, is_anomaly, last_traded_at, last_fetch_at, trust_score, rank)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
          for (const x of rows)
            ins.run(fid, t.coin_id, r.fetchedAt, x.venue, x.exchange, x.exchange_name, x.pair, x.is_dex, x.price_usd, x.volume_usd,
              x.spread_pct, x.depth_up_usd, x.depth_down_usd, x.is_stale, x.is_anomaly, x.last_traded_at, x.last_fetch_at, x.trust_score, x.rank);
        });
        nTickers += rows.length;
        if (rows.length < 100) break;
      }
    } catch (e) {
      errors.push(`tickers ${t.coin_id}: ${(e as Error).message}`);
    }

    // Solana pools (GeckoTerminal data).
    try {
      const r = await cg.tokenPools(t.mint);
      const pools = r.json.data ?? [];
      tx(() => {
        const fid = saveRaw(runId, "pools", t.coin_id, r, pools.length);
        const ins = d.prepare(`INSERT INTO pools(fetch_id, coin_id, sampled_at, pool, name, dex, reserve_usd, volume_h24_usd, price_usd,
          buys_h1, sells_h1, buyers_h1, sellers_h1, unique_traders_h24) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
        for (const p of pools) {
          const a = p.attributes ?? {};
          const tx1 = a.transactions?.h1 ?? {};
          const tx24 = a.transactions?.h24 ?? {};
          const num = (v: unknown) => (v === null || v === undefined || v === "" ? null : Number(v));
          ins.run(fid, t.coin_id, r.fetchedAt, a.address ?? p.id, a.name ?? null, p.relationships?.dex?.data?.id ?? null,
            num(a.reserve_in_usd), num(a.volume_usd?.h24), num(a.base_token_price_usd),
            num(tx1.buys), num(tx1.sells), num(tx1.buyers), num(tx1.sellers), num(tx24.unique_traders ?? null));
        }
      });
      nPools += pools.length;
      // Pin this run's DEX tickers to pool addresses by matching 24h volumes.
      if (tickerFids.length) {
        const dex = d.prepare(`SELECT venue, exchange, pair, is_dex, volume_usd FROM tickers WHERE fetch_id IN (${tickerFids.join(",")}) AND is_dex = 1`).all() as any[];
        const map = matchPools(dex, pools.map((p) => ({
          pool: p.attributes?.address ?? p.id, dex: p.relationships?.dex?.data?.id ?? null, name: p.attributes?.name ?? null,
          volume_h24_usd: p.attributes?.volume_usd?.h24 == null ? null : Number(p.attributes.volume_usd.h24),
        })));
        const up = d.prepare(`UPDATE tickers SET pool = ? WHERE fetch_id IN (${tickerFids.join(",")}) AND venue = ?`);
        tx(() => { for (const [venue, pool] of map) up.run(pool, venue); });
      }
    } catch (e) {
      errors.push(`pools ${t.coin_id}: ${(e as Error).message}`);
    }
  }

  // Tokens lent to the MM, for every mandate that lists loan wallets.
  const nWallets = await collectInventory(runId, errors);

  const finishedAt = new Date().toISOString();
  d.prepare(`UPDATE runs SET finished_at = ?, ok = ?, errors = ?, plan = ? WHERE id = ?`).run(finishedAt, errors.length ? 0 : 1, errors.join("\n") || null, cg.plan(), runId);
  // Extend the evidence hash chain with this run (and any earlier run not yet in it).
  try { extendAnchors(runId); } catch (e) { errors.push(`anchors: ${(e as Error).message}`); }
  writeFileSync(join(DATA_DIR, "heartbeat.json"), JSON.stringify({ runId, startedAt, finishedAt, plan: cg.plan(), tickers: nTickers, pools: nPools, wallets: nWallets, errors }, null, 2));
  log(`run ${runId} plan=${cg.plan()} tickers=${nTickers} pools=${nPools} wallets=${nWallets} errors=${errors.length}${errors.length ? " :: " + errors.map((e) => e.slice(0, 160)).join(" | ") : ""}`);
  return { ok: errors.length === 0, errors };
}

async function main() {
  if (!takeLock()) {
    log("another collector holds the lock; exiting");
    return;
  }
  const release = () => { try { unlinkSync(LOCK); } catch {} };
  process.on("exit", release);
  process.on("SIGINT", () => process.exit(0));
  process.on("SIGTERM", () => process.exit(0));

  if (!process.argv.includes("--loop")) {
    await runOnce();
    return;
  }
  log(`collector loop started pid=${process.pid} every ${INTERVAL_MS / 60000} min`);
  try { const n = backfillPools(); if (n) log(`pinned ${n} earlier DEX ticker groups to pool addresses`); } catch (e) { log(`pool backfill failed: ${(e as Error).message}`); }
  for (;;) {
    try {
      await runOnce();
    } catch (e) {
      log(`run crashed: ${(e as Error).stack}`);
    }
    const next = Math.ceil((Date.now() + 1000) / INTERVAL_MS) * INTERVAL_MS;
    await new Promise((r) => setTimeout(r, next - Date.now()));
  }
}

main();
