/** SQLite store (node:sqlite, no native deps). Raw responses live gzipped on disk; rows point at them. */
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { gzipSync } from "node:zlib";
import { DATA_DIR } from "./env.ts";
import { redact, type RawResponse } from "./cg.ts";

export const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 10000;
CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY, started_at TEXT NOT NULL, finished_at TEXT, plan TEXT, ok INTEGER, errors TEXT
);
CREATE TABLE IF NOT EXISTS fetches (
  id INTEGER PRIMARY KEY, run_id INTEGER, kind TEXT NOT NULL, coin_id TEXT, url TEXT NOT NULL,
  fetched_at TEXT NOT NULL, status INTEGER, sha256 TEXT NOT NULL, raw_path TEXT NOT NULL, n INTEGER
);
CREATE INDEX IF NOT EXISTS fetches_kind ON fetches(kind, coin_id, fetched_at);
CREATE INDEX IF NOT EXISTS fetches_run ON fetches(run_id, kind);
CREATE TABLE IF NOT EXISTS tickers (
  fetch_id INTEGER NOT NULL, coin_id TEXT NOT NULL, sampled_at TEXT NOT NULL, venue TEXT NOT NULL,
  exchange TEXT NOT NULL, exchange_name TEXT, pair TEXT NOT NULL, is_dex INTEGER NOT NULL,
  price_usd REAL, volume_usd REAL, spread_pct REAL, depth_up_usd REAL, depth_down_usd REAL,
  is_stale INTEGER, is_anomaly INTEGER, last_traded_at TEXT, last_fetch_at TEXT, trust_score TEXT, rank INTEGER
);
CREATE INDEX IF NOT EXISTS tickers_cv ON tickers(coin_id, venue, sampled_at);
CREATE INDEX IF NOT EXISTS tickers_ct ON tickers(coin_id, sampled_at);
CREATE TABLE IF NOT EXISTS pools (
  fetch_id INTEGER NOT NULL, coin_id TEXT NOT NULL, sampled_at TEXT NOT NULL, pool TEXT NOT NULL, name TEXT,
  dex TEXT, reserve_usd REAL, volume_h24_usd REAL, price_usd REAL,
  buys_h1 INTEGER, sells_h1 INTEGER, buyers_h1 INTEGER, sellers_h1 INTEGER, unique_traders_h24 INTEGER
);
CREATE INDEX IF NOT EXISTS pools_cp ON pools(coin_id, pool, sampled_at);
CREATE TABLE IF NOT EXISTS prices (
  fetch_id INTEGER NOT NULL, sampled_at TEXT NOT NULL, coin_id TEXT NOT NULL, usd REAL, change_24h REAL, vol_24h REAL
);
CREATE INDEX IF NOT EXISTS prices_c ON prices(coin_id, sampled_at);
CREATE TABLE IF NOT EXISTS inventory (
  fetch_id INTEGER, sampled_at TEXT NOT NULL, mandate_id TEXT NOT NULL, wallet TEXT NOT NULL, mint TEXT NOT NULL,
  balance REAL, source TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS inventory_m ON inventory(mandate_id, sampled_at);
CREATE TABLE IF NOT EXISTS transfers (
  id TEXT PRIMARY KEY, fetch_id INTEGER, mandate_id TEXT NOT NULL, wallet TEXT NOT NULL, mint TEXT NOT NULL,
  tx_hash TEXT, block_ts TEXT NOT NULL, direction TEXT NOT NULL, amount REAL NOT NULL, counterparty TEXT
);
CREATE INDEX IF NOT EXISTS transfers_m ON transfers(mandate_id, block_ts);
`;

let _db: DatabaseSync | undefined;
/** Columns added after the first release, appended in this order (so a fresh copy lines up with the live one). */
export function migrate(d: DatabaseSync) {
  const cols = (d.prepare(`PRAGMA table_info(tickers)`).all() as any[]).map((c) => c.name);
  if (!cols.includes("pool")) d.exec(`ALTER TABLE tickers ADD COLUMN pool TEXT`);
}

export function db(path = join(DATA_DIR, "kept.sqlite")): DatabaseSync {
  if (_db) return _db;
  // A replay (npm run demo on committed demo-data) never writes: the files stay as committed.
  if (process.env.KEPT_REPLAY === "1") return (_db = new DatabaseSync(path, { readOnly: true }));
  mkdirSync(dirname(path), { recursive: true });
  _db = new DatabaseSync(path);
  _db.exec(SCHEMA);
  migrate(_db);
  return _db;
}

/** Write the raw body gzipped and record the fetch. Returns the fetch id. */
export function saveRaw(runId: number | null, kind: string, coinId: string | null, r: RawResponse, n: number | null): number {
  const t = r.fetchedAt;
  const rel = join("raw", t.slice(0, 10), coinId ?? "_", `${t.slice(11, 19).replace(/:/g, "")}-${kind}.json.gz`);
  const abs = join(DATA_DIR, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, gzipSync(r.body));
  const res = db()
    .prepare(`INSERT INTO fetches(run_id, kind, coin_id, url, fetched_at, status, sha256, raw_path, n) VALUES (?,?,?,?,?,?,?,?,?)`)
    .run(runId, kind, coinId, redact(r.url), t, r.status, r.sha256, relative(DATA_DIR, abs), n);
  return Number(res.lastInsertRowid);
}

export function tx<T>(fn: () => T): T {
  const d = db();
  d.exec("BEGIN");
  try {
    const out = fn();
    d.exec("COMMIT");
    return out;
  } catch (e) {
    d.exec("ROLLBACK");
    throw e;
  }
}
