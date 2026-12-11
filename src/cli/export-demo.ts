/**
 * npm run export-demo -- [--hours 24 | --from ISO --to ISO] [--out demo-data]
 *
 * Writes a self-contained replay of collected data that can be committed and run from a fresh clone
 * (`npm run demo`), so nobody needs days of collection to see Kept work:
 *  - every mandate token's tickers, plus other tokens' tickers on the exchanges that mandates and the
 *    league table use (the investigator and the verdict check compare across tokens);
 *  - prices, pools, inventory and transfers for the window;
 *  - raw gzipped responses for mandate tokens, prices and wallet balances, so evidence links and `npm run verify` work
 *    (not raw wallet transfers, and no counterparty address below the alert size: those are other people's wallets);
 *  - investigations, decision briefs, reports and settlement ledgers, the public Squads addresses, and the agent's notices and log.
 * No secrets live in data/ (keys are in keys/ and .env), and raw URLs are stored with keys stripped.
 */
import { homedir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DATA_DIR, ROOT } from "../env.ts";
import { SCHEMA, migrate } from "../store.ts";
import { listMandates, loadMandate } from "../sla/mandate.ts";
import { DEXES, TIER1 } from "../sla/standard.ts";

const args = process.argv.slice(2);
const opt = (k: string) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
const out = resolve(ROOT, opt("--out") ?? "demo-data");
if (out === resolve(DATA_DIR)) throw new Error("--out must differ from the live data folder");

const src = new DatabaseSync(join(DATA_DIR, "kept.sqlite"), { readOnly: true });
const last = (src.prepare(`SELECT max(sampled_at) t FROM tickers`).get() as any).t as string;
// Normalised to toISOString() form: stored times and file names compare as strings, and "…00Z" sorts after
// "…00.000Z", which would drop the first period's reports and samples.
const iso = (x: string) => {
  const t = Date.parse(x);
  if (Number.isNaN(t)) throw new Error(`not a time: ${x}`);
  return new Date(t).toISOString();
};
const to = iso(opt("--to") ?? new Date(Date.parse(last) + 1000).toISOString());
// Start at a UTC midnight (a settlement-period boundary), so the window holds whole periods and their reports.
const DAY = 24 * 3600_000;
const from = iso(opt("--from") ?? new Date(Math.floor((Date.parse(to) - Number(opt("--hours") ?? 24) * 3600_000) / DAY) * DAY).toISOString());
src.close();

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const db = new DatabaseSync(join(out, "kept.sqlite"));
db.exec(SCHEMA.replace("PRAGMA journal_mode = WAL;", "PRAGMA journal_mode = DELETE;"));
migrate(db);
db.exec(`ATTACH DATABASE '${join(DATA_DIR, "kept.sqlite").replace(/'/g, "''")}' AS src`);

const mandates = listMandates().map(loadMandate);
const coins = [...new Set(mandates.map((m) => m.coin_id))];
const exchanges = [...new Set([...mandates.flatMap((m) => m.venues.map((v) => v.venue.split(":")[0])), ...TIER1, ...DEXES])];
const q = (xs: string[]) => xs.map((x) => `'${x.replace(/'/g, "''")}'`).join(",");

const run = (sql: string, ...p: any[]) => Number(db.prepare(sql).run(...p).changes);
const n: Record<string, number> = {};
n.tickers = run(
  `INSERT INTO main.tickers SELECT * FROM src.tickers WHERE sampled_at >= ? AND sampled_at < ?
     AND (coin_id IN (${q(coins)}) OR (exchange IN (${q(exchanges)}) AND venue NOT LIKE '%#%'))`, from, to);
n.prices = run(`INSERT INTO main.prices SELECT * FROM src.prices WHERE sampled_at >= ? AND sampled_at < ?`, from, to);
n.pools = run(`INSERT INTO main.pools SELECT * FROM src.pools WHERE sampled_at >= ? AND sampled_at < ? AND coin_id IN (${q(coins)})`, from, to);
n.inventory = run(`INSERT INTO main.inventory SELECT * FROM src.inventory WHERE sampled_at >= ? AND sampled_at < ?`, from, to);
n.transfers = run(`INSERT INTO main.transfers SELECT * FROM src.transfers WHERE block_ts >= ? AND block_ts < ?`, from, to);
// Counterparties of ordinary transfers are other people's wallets: keep them only where they raised an alert.
for (const m of mandates)
  if (m.loan?.wallets?.length)
    run(`UPDATE main.transfers SET counterparty = NULL WHERE mandate_id = ? AND amount < ?`, m.id, m.loan.loaned_amount * (m.loan.large_transfer_fraction ?? 0.01));
n.runs = run(`INSERT INTO main.runs SELECT * FROM src.runs WHERE started_at >= ? AND started_at < ?`, from, to);
n.fetches = run(`INSERT INTO main.fetches SELECT * FROM src.fetches WHERE fetched_at >= ? AND fetched_at < ?`, from, to);

// Raw responses: mandate tokens, prices (coin_id NULL) and wallets. Others keep their fetch rows (URL, sha256) only.
// Raw wallet_transfers responses list counterparties' addresses, so they stay out; their fetch rows keep URL and sha256.
const raws = db.prepare(`SELECT raw_path FROM main.fetches WHERE (coin_id IS NULL OR coin_id IN (${q(coins)})) AND kind != 'wallet_transfers'`).all() as any[];
let copied = 0;
for (const r of raws) {
  const a = join(DATA_DIR, r.raw_path);
  if (!existsSync(a)) continue;
  mkdirSync(join(out, r.raw_path, ".."), { recursive: true });
  cpSync(a, join(out, r.raw_path));
  copied++;
}
db.exec("DETACH DATABASE src");
db.exec("VACUUM");
db.close();

for (const d of ["investigations", "reports", "settlements", "briefs"]) if (existsSync(join(DATA_DIR, d))) cpSync(join(DATA_DIR, d), join(out, d), { recursive: true });
// Public multisig addresses (no keys) and what the agent did and said, so the replay shows the loop and the chain.
for (const f of ["squads-devnet.json", "notices.log", "agent.log", "heartbeat.json", "anchors.jsonl", "anchors-published.jsonl"]) {
  if (!existsSync(join(DATA_DIR, f))) continue;
  // Logs are committed with the demo: local paths in stack traces become relative.
  if (f.endsWith(".log")) writeFileSync(join(out, f), readFileSync(join(DATA_DIR, f), "utf8").split(ROOT).join(".").split(homedir()).join("~"));
  else cpSync(join(DATA_DIR, f), join(out, f));
}
// Investigations of incidents outside the window would point at samples the replay does not have.
const idir = join(out, "investigations");
if (existsSync(idir))
  for (const m of readdirSync(idir))
    for (const f of readdirSync(join(idir, m))) {
      if (!f.endsWith(".json")) continue; // by-hash/ snapshots are kept below only if a report cites them
      const inc = JSON.parse(readFileSync(join(idir, m, f), "utf8")).incident;
      if (!inc || inc.start < from || inc.end > to) rmSync(join(idir, m, f));
    }
// Reports outside the window would fail `verify` for missing raw files: keep only those inside it.
const rdir = join(out, "reports");
if (existsSync(rdir))
  for (const m of readdirSync(rdir))
    for (const f of readdirSync(join(rdir, m))) {
      const [a, b] = f.replace(/\.json$/, "").split("_").map((x) => x.replace(/T(\d{2})(\d{2})(\d{2})(\d{3})Z/, "T$1:$2:$3.$4Z"));
      // A period ends at the slot after its last sample, so allow one interval past `to`.
      // Reports from before version 2 don't cite every input, so verify can't fully check them: leave them out.
      const why = a < from ? `starts before ${from}` : b > new Date(Date.parse(to) + 5 * 60_000).toISOString() ? `ends after ${to}` : (JSON.parse(readFileSync(join(rdir, m, f), "utf8")).version ?? 1) < 2 ? "format version 1" : "";
      if (why) { rmSync(join(rdir, m, f)); console.log(`report left out: ${m}/${f} (${why})`); }
      else console.log(`report in window: ${m}/${f}${Date.parse(b) - Date.parse(a) === DAY && Date.parse(a) % DAY === 0 ? " (a settlement period)" : " (a preview window)"}`);
    }

// What the remaining reports cite: raw responses (e.g. other tokens' tickers a corroboration read) and
// investigation snapshots, so `verify` works offline on every exported report.
const keepSnaps = new Set<string>();
if (existsSync(rdir))
  for (const m of readdirSync(rdir))
    for (const f of readdirSync(join(rdir, m))) {
      const rep = JSON.parse(readFileSync(join(rdir, m, f), "utf8"));
      for (const v of rep.verdicts ?? []) keepSnaps.add(v.file);
      for (const e of Object.values(rep.evidence ?? {}) as Array<{ raw_path: string }>) {
        if (/-wallet_transfers\.json\.gz$/.test(e.raw_path)) continue; // other people's addresses: never shipped
        const src = join(DATA_DIR, e.raw_path), dst = join(out, e.raw_path);
        if (existsSync(src) && !existsSync(dst)) { mkdirSync(dirname(dst), { recursive: true }); cpSync(src, dst); copied++; }
      }
    }
if (existsSync(idir))
  for (const m of readdirSync(idir)) {
    const snaps = join(idir, m, "by-hash");
    if (existsSync(snaps)) for (const f of readdirSync(snaps)) if (!keepSnaps.has(join("investigations", m, "by-hash", f))) rmSync(join(snaps, f));
  }

// Ship only reports that pass verify against this folder, so a judge never meets a failing one.
let dropped = 0;
if (existsSync(rdir))
  for (const m of readdirSync(rdir))
    for (const f of readdirSync(join(rdir, m))) {
      try {
        execFileSync(process.execPath, ["--no-warnings", "--import", "tsx", join(import.meta.dirname, "verify.ts"), join(rdir, m, f)], { stdio: "pipe" });
      } catch (e: any) {
        if (e.status === 3) { console.log(`report held:      ${m}/${f} (verifies; not payable until a human overrides, as the agent decided)`); continue; }
        const why = String(e.stdout ?? "").split("\n").find((l) => l.includes("FAIL"))?.replace(/^\s*FAIL should hold, but does not:\s*/, "") ?? "verify failed";
        console.log(`report left out: ${m}/${f} (fails verify on the exported data: ${why.slice(0, 140)})`);
        rmSync(join(rdir, m, f));
        dropped++;
      }
    }
if (dropped) console.log(`Left out ${dropped} report(s) that do not pass verify on the exported data.`);

writeFileSync(
  join(out, "REPLAY.json"),
  JSON.stringify({ kind: "kept.replay", exported_at: new Date().toISOString(), window: { from, to }, counts: { ...n, raw_files: copied }, note: "Recorded CoinGecko data replayed by `npm run demo`. Not live." }, null, 2),
);
console.log(`Exported ${from} → ${to} to ${out}`);
console.log(Object.entries({ ...n, raw_files: copied }).map(([k, v]) => `  ${k.padEnd(10)} ${v}`).join("\n"));
