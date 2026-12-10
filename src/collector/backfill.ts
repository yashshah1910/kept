/** Pin DEX tickers stored before pool matching existed, using each run's own stored pools data. */
import { db, tx } from "../store.ts";
import { matchPools } from "./normalize.ts";

export function backfillPools(): number {
  const d = db();
  const todo = d.prepare(`SELECT DISTINCT f.run_id, t.coin_id FROM tickers t JOIN fetches f ON f.id = t.fetch_id
                          WHERE t.is_dex = 1 AND t.pool IS NULL AND f.run_id IS NOT NULL`).all() as any[];
  let n = 0;
  for (const { run_id, coin_id } of todo) {
    const fids = (d.prepare(`SELECT id FROM fetches WHERE run_id = ? AND coin_id = ? AND kind LIKE 'tickers_p%'`).all(run_id, coin_id) as any[]).map((r) => r.id);
    const pfid = (d.prepare(`SELECT id FROM fetches WHERE run_id = ? AND coin_id = ? AND kind = 'pools'`).get(run_id, coin_id) as any)?.id;
    if (!fids.length || !pfid) continue;
    const dex = d.prepare(`SELECT venue, exchange, pair, is_dex, volume_usd FROM tickers WHERE fetch_id IN (${fids.join(",")}) AND is_dex = 1`).all() as any[];
    const pools = d.prepare(`SELECT pool, dex, name, volume_h24_usd FROM pools WHERE fetch_id = ?`).all(pfid) as any[];
    const map = matchPools(dex, pools);
    const up = d.prepare(`UPDATE tickers SET pool = ? WHERE fetch_id IN (${fids.join(",")}) AND venue = ?`);
    tx(() => { for (const [venue, pool] of map) { up.run(pool, venue); n++; } });
  }
  return n;
}
