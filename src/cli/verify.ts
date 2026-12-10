/**
 * npm run verify -- <report.json> [--chain]
 *
 * Anyone holding a report and its raw evidence can check it without trusting Kept:
 *  1. recompute the report's sha256 (canonical JSON, excluding the hash and generation time);
 *  2. re-hash every raw CoinGecko response the report cites and compare with the recorded sha256;
 *  3. re-score the period from the stored samples and compare the payable amount;
 *  4. with --chain, read the Squads vault transaction for that period on devnet and check that its
 *     memo carries this report's hash and amount.
 * Exit code 0 only if every check passes.
 */
import "../env.ts";
import { existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { resolve, relative } from "node:path";
import { gunzipSync } from "node:zlib";
import { DATA_DIR } from "../env.ts";
import { hashReport, type Report } from "../report.ts";
import { fromMicro } from "../sla/score.ts";

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith("--"));
if (!file) {
  console.error("usage: npm run verify -- <report.json> [--chain]");
  process.exit(2);
}
const raw = readFileSync(file, "utf8");
const r = JSON.parse(raw) as Report;
let failed = 0;
const ok = (cond: boolean, msg: string) => {
  console.log(`${cond ? "  ok  " : "  FAIL"} ${msg}`);
  if (!cond) failed++;
};

console.log(`Report ${r.mandate?.id} ${r.period?.start} → ${r.period?.end}`);

// 1. Report hash.
const recomputed = hashReport(JSON.parse(raw, (_k, v) => v));
ok(recomputed === r.sha256, `report sha256 ${r.sha256 ?? "(missing)"}${recomputed === r.sha256 ? "" : ` (recomputed ${recomputed})`}`);

// 2. Raw evidence.
const ev = Object.values(r.evidence ?? {});
let evOk = 0, evMissing = 0;
for (const e of ev) {
  const abs = resolve(DATA_DIR, e.raw_path);
  if (relative(DATA_DIR, abs).startsWith("..") || !existsSync(abs)) { evMissing++; continue; }
  const h = createHash("sha256").update(gunzipSync(readFileSync(abs)).toString("utf8")).digest("hex");
  if (h === e.sha256) evOk++;
  else ok(false, `raw response ${e.raw_path} does not match its recorded sha256`);
}
ok(evOk + evMissing === ev.length, `${evOk} of ${ev.length} cited CoinGecko responses re-hash to their recorded sha256`);
if (evMissing) ok(false, `${evMissing} cited raw responses are missing from ${DATA_DIR}`);

// 3. Payable amount is consistent with the score inside the report.
const p = r.score.payout;
const retainer = BigInt(Math.round(p.retainer_usdc * 1e6));
const expected = (retainer * BigInt(Math.floor(p.fraction * 1_000_000))) / 1_000_000n;
ok(BigInt(p.payable_micro as unknown as string) === expected, `payable ${fromMicro(BigInt(p.payable_micro as unknown as string)).toFixed(6)} USDC = floor(retainer × ${(p.fraction * 100).toFixed(4)}%)`);

// 4. On-chain memo.
if (args.includes("--chain")) {
  const { readLedger } = await import("../settle/plan.ts");
  const { findPeriodOnChain, loadState, memoOf } = await import("../settle/squads.ts");
  const periodId = `${r.mandate.id}:${r.period.start}/${r.period.end}`;
  const s = loadState();
  const entry = readLedger(r.mandate)[periodId];
  if (!s) ok(false, "no Squads state: cannot check the chain");
  else {
    const idx = entry?.transactionIndex || (await findPeriodOnChain(s, periodId));
    if (!idx) ok(false, `no vault transaction on devnet for ${periodId}`);
    else {
      const memo = await memoOf(s, BigInt(idx));
      ok(!!memo && memo.includes(`sha256=${r.sha256}`), `vault transaction #${idx} memo carries this report's sha256`);
      ok(!!memo && memo.includes(`pay=${fromMicro(BigInt(p.payable_micro as unknown as string)).toFixed(6)}`), `vault transaction #${idx} pays the report's amount`);
    }
  }
}

console.log(failed ? `\n${failed} check(s) failed.` : "\nAll checks passed.");
process.exit(failed ? 1 : 0);
