/**
 * npm run tamper -- <report.json>
 *
 * Shows that `verify` catches a forger who edits a report AND recomputes its score and hash. Each
 * forgery is a way to raise the market maker's pay (whether it does depends on the report's data:
 * the output says which), then re-scores the period and re-hashes the report so check 1 passes;
 * `verify` must still fail on the inputs.
 * Forged copies go to a temp folder; the original report is not touched.
 * Exit code 0 only if every forgery is caught.
 */
import "../env.ts";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, symlinkSync, mkdirSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { hashReport, type Report } from "../report.ts";
import { GENESIS, headOf, readAnchors, runDigest } from "../anchor.ts";
import { fromMicro, incidentsFrom, scorePeriod } from "../sla/score.ts";
import { contextFromPrices } from "../sla/load.ts";
import type { Sample } from "../sla/types.ts";

const file = process.argv[2];
if (!file) {
  console.error("usage: npm run tamper -- <report.json>");
  process.exit(2);
}
const original = readFileSync(file, "utf8");
const base = resolve(dirname(file), "..", "..");

/** The venues to flatter: those with the most breaches. */
const worst = (r: Report) => r.score.venues.filter((v) => v.counts.breach > 0).map((v) => v.venue);

const step = (r: Report) => r.mandate.sample_interval_min * 60_000;

/** Raw files a forgery replaced in the temp tree; put back (as links to the real files) after each forgery. */
const touched = new Set<string>();
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/**
 * Rewrite the cited responses behind the breaching venues' samples so those venues look healthy, and the
 * samples with them. Every content check passes: the files are self-consistent. Only the evidence chain
 * remembers what was collected.
 */
function editResponses(r: Report, tmp: string) {
  const changed = new Map<number, any>();
  for (const v of r.score.venues)
    for (const sl of v.slots) {
      const smp = sl.sample;
      if (sl.status !== "breach" || !smp?.fetch_id || !smp.rank) continue;
      const e = r.evidence[smp.fetch_id];
      const j = changed.get(smp.fetch_id) ?? JSON.parse(gunzipSync(readFileSync(join(tmp, e.raw_path))).toString("utf8"));
      const page = Number(/[?&]page=(\d+)/.exec(e.url)?.[1] ?? 1);
      const t = j.tickers?.[smp.rank - 1 - (page - 1) * 100];
      if (!t) continue;
      t.bid_ask_spread_percentage = smp.spread_pct = 0.1;
      t.cost_to_move_up_usd = smp.depth_up_usd = 250_000;
      t.cost_to_move_down_usd = smp.depth_down_usd = 250_000;
      t.is_stale = smp.is_stale = false;
      changed.set(smp.fetch_id, j);
    }
  for (const [fid, j] of changed) {
    const e = r.evidence[fid];
    const body = JSON.stringify(j);
    rmSync(join(tmp, e.raw_path)); // a link to the real file: remove the link, never write through it
    writeFileSync(join(tmp, e.raw_path), gzipSync(body));
    touched.add(e.raw_path);
    e.sha256 = sha(body);
  }
}

/** Edit the responses, then rebuild the chain over them (run numbers shifted by `shift`), self-consistently. */
function rebuildChain(r: Report, tmp: string, shift: number) {
  editResponses(r, tmp);
  const now = new Map(Object.values(r.evidence).map((e) => [e.raw_path, e.sha256]));
  let prev = GENESIS;
  const out = readAnchors(tmp).map((l) => {
    const files = l.files.map(([p, h]) => [p, now.get(p) ?? h] as [string, string]);
    const digest = runDigest(files.map(([raw_path, sha256]) => ({ raw_path, sha256 })));
    const run = l.run + shift;
    const x = { ...l, run, files, digest, prev, head: headOf(prev, run, l.at, digest) };
    prev = x.head;
    return x;
  });
  writeFileSync(join(tmp, "anchors.jsonl"), out.map((l) => JSON.stringify(l)).join("\n") + "\n");
}

/** Remove one run's tickers responses, samples and sampling slot from the report; returns the removed files. */
function dropRun(r: Report, slot: string): string[] {
  const t0 = Date.parse(slot);
  const inSlot = (iso: string) => Date.parse(iso) >= t0 && Date.parse(iso) < t0 + step(r);
  for (const v of r.score.venues) for (const s of v.slots) if (s.sample && inSlot(s.sample.sampled_at)) delete s.sample;
  const gone: string[] = [];
  for (const [id, e] of Object.entries(r.evidence)) if (/\/tickers/.test(e.url) && inSlot(e.fetched_at)) { gone.push(e.raw_path); delete r.evidence[Number(id)]; }
  r.context!.monitor_slots = r.context!.monitor_slots.filter((x) => !inSlot(x));
  return gone;
}

/** Other tokens' first-page tickers files in the tree (a demo export ships only what its reports cite). */
function otherTokenFiles(r: Report, tmp: string): string[] {
  const files: string[] = [];
  for (const day of readdirSync(join(tmp, "raw")))
    for (const coin of readdirSync(join(tmp, "raw", day)))
      if (coin !== "_" && coin !== r.mandate.coin_id)
        for (const f of readdirSync(join(tmp, "raw", day, coin))) if (/-tickers_p1\.json\.gz$/.test(f)) files.push(join("raw", day, coin, f));
  return files;
}
const needOtherTokens = (r: Report, tmp: string) => (otherTokenFiles(r, tmp).length ? null : "this data folder holds no other token's responses to misuse");

const FORGERIES: Record<string, { what: string; apply: (r: Report, tmp: string) => void; needsPublishedHeads?: boolean; needsChain?: boolean; skip?: (r: Report, tmp: string) => string | null }> = {
  approve: {
    what: "write every human override flag into the report, so a held period reads as cleared",
    // Offline this passes on purpose: approvals are flags anyone holding the file can write. What makes a period
    // paid is a Squads vault transaction carrying the report's hash, approved and executed by two human members.
    needsChain: true,
    apply: (r) => { r.approvals = ["--approve-reclass", "--accept-unresolved", "--accept-inventory", "--accept-thin-evidence"]; },
  },
  edit: {
    what: "rewrite the stored CoinGecko responses behind the breaches so the venues look healthy, re-hash them",
    apply: editResponses,
  },
  rechain: {
    what: "the same, and rebuild the whole evidence chain so it lists the rewritten responses",
    needsPublishedHeads: true,
    apply: (r, tmp) => rebuildChain(r, tmp, 0),
  },
  renumber: {
    what: "the same, with every run renumbered past any head published so far, ready for one freshly signed head",
    needsPublishedHeads: true,
    apply: (r, tmp) => rebuildChain(r, tmp, 1_000_000),
  },
  verdict: {
    what: "add a forged 'excused' investigation for each breaching venue, hashed, with a claimed corroboration",
    apply: (r, tmp) => {
      r.verdicts ??= [];
      for (const v of r.score.venues) if (worst(r).includes(v.venue)) {
        const start = v.slots[0].slot, end = new Date(Date.parse(v.slots.at(-1)!.slot) + step(r)).toISOString();
        const incident = { venue: v.venue, start, end, minutes: (Date.parse(end) - Date.parse(start)) / 60_000, slots: v.slots.length };
        const body = JSON.stringify({ kind: "kept.investigation", mandate_id: r.mandate.id, incident, finding: { classification: "excused", confidence: "high", headline: "Exchange-wide outage", notice_markdown: "", cause: "forged" } });
        const sha256 = createHash("sha256").update(body).digest("hex");
        const rel = join("investigations", "forged", `${sha256}.json`);
        writeFileSync(join(tmp, rel), body);
        r.verdicts.push({ venue: v.venue, start, end, classification: "excused", applied: true, file: rel, sha256, corroboration: { ok: true, basis: "forged", fetch_ids: [] } });
        r.context!.excused_slots[v.venue] = v.slots.map((s) => s.slot);
      }
    },
  },
  relabel: {
    what: "forged 'excused' verdicts corroborated by other tokens' real responses relabelled as fake coins fetched just before",
    skip: needOtherTokens,
    apply: (r, tmp) => {
      FORGERIES.verdict.apply(r, tmp);
      // Real stored tickers files of other tokens, cited under made-up coins and an earlier time, so each looks
      // like a token that was on the exchange an hour ago and vanished during the incident.
      const files: string[] = [];
      for (const day of readdirSync(join(tmp, "raw")))
        for (const coin of readdirSync(join(tmp, "raw", day)))
          if (coin !== "_" && coin !== r.mandate.coin_id)
            for (const f of readdirSync(join(tmp, "raw", day, coin))) if (/-tickers_p1\.json\.gz$/.test(f)) files.push(join("raw", day, coin, f));
      let id = 900_000_000;
      for (const v of r.verdicts ?? []) {
        if (!v.corroboration) continue;
        const ids: number[] = [];
        for (const [i, f] of files.slice(0, 40).entries()) {
          const at = new Date(Date.parse(v.start) - 15 * 60_000).toISOString();
          const sha256 = createHash("sha256").update(gunzipSync(readFileSync(join(tmp, f))).toString("utf8")).digest("hex");
          r.evidence[id] = { fetch_id: id, url: `https://pro-api.coingecko.com/api/v3/coins/fake${i}/tickers?page=1`, fetched_at: at, sha256, raw_path: f };
          ids.push(id++);
        }
        v.corroboration.fetch_ids = ids;
      }
    },
  },
  plant: {
    what: "plant other tokens' responses, rewritten as three coins' earlier baseline, then cite them for a forged verdict",
    skip: needOtherTokens,
    apply: (r, tmp) => {
      FORGERIES.verdict.apply(r, tmp);
      const day = r.period.start.slice(0, 10);
      const coins = readdirSync(join(tmp, "raw", day)).filter((c) => c !== "_" && c !== r.mandate.coin_id);
      const donor = readdirSync(join(tmp, "raw", day, coins[0])).filter((f) => /-tickers_p1\./.test(f)).sort()[0];
      const content = JSON.parse(gunzipSync(readFileSync(join(tmp, "raw", day, coins[0], donor))).toString("utf8"));
      const early = new Date(Date.parse(r.period.start) - 10 * 60_000);
      const hhmmss = early.toISOString().slice(11, 19).replace(/:/g, "");
      let id = 910_000_000;
      const planted: number[] = [];
      for (const coin of coins.slice(1, 4)) {
        // Relabel every ticker as this coin's, so only the timing inside the file can give it away.
        const body = JSON.stringify({ ...content, tickers: content.tickers.map((t: any) => ({ ...t, coin_id: coin })) });
        const rel = join("raw", day, coin, `${hhmmss}-tickers_p1.json.gz`);
        writeFileSync(join(tmp, rel), gzipSync(body));
        r.evidence[id] = { fetch_id: id, url: `https://pro-api.coingecko.com/api/v3/coins/${coin}/tickers?page=1`, fetched_at: early.toISOString(), sha256: createHash("sha256").update(body).digest("hex"), raw_path: rel };
        planted.push(id++);
      }
      for (const v of r.verdicts ?? []) if (v.corroboration) v.corroboration.fetch_ids = planted;
    },
  },
  inventory: {
    what: "fill the gaps in the loaned-inventory record so its coverage gate stops blocking settlement",
    apply: (r) => {
      const inv = r.inventory;
      if (!inv) return;
      const have = new Set(inv.series.map((x) => x.t));
      for (let t = Date.parse(r.period.start); t < Date.parse(r.period.end); t += step(r)) {
        const iso = new Date(t).toISOString();
        if (!have.has(iso)) inv.series.push({ t: iso, total: inv.loaned });
      }
      inv.series.sort((a, b) => a.t.localeCompare(b.t));
      if (inv.series[0]) inv.series[0].total = inv.loaned; // and smooth over the lowest reading
      inv.covered = inv.slots = inv.series.length;
    },
  },
  noinventory: {
    what: "stop citing the wallet-balance responses (as if read over RPC), then report full coverage and no alerts",
    apply: (r) => {
      for (const [id, e] of Object.entries(r.evidence)) if (/-wallet_(balances|transfers)\.json\.gz$/.test(e.raw_path)) delete r.evidence[Number(id)];
      const inv = r.inventory;
      if (!inv) return;
      inv.covered = inv.slots;
      inv.alerts = [];
      inv.below_floor_slots = 0;
    },
  },
  droprun: {
    what: "drop one whole run: its responses, its samples and its sampling slot",
    apply: (r) => { dropRun(r, r.context!.monitor_slots.at(-1)!); },
  },
  deleterun: {
    what: "drop the run in the middle of the longest outage and delete its responses from disk, so that slot reads as no data and shortens the outage",
    apply: (r, tmp) => {
      const v = [...r.score.venues].sort((a, b) => (b.longest_outage_min ?? 0) - (a.longest_outage_min ?? 0))[0];
      const breach = v.slots.filter((s) => s.status === "breach").map((s) => s.slot);
      const slot = breach[Math.floor(breach.length / 2)] ?? r.context!.monitor_slots.at(-1)!;
      for (const rel of dropRun(r, slot)) if (existsSync(join(tmp, rel))) { rmSync(join(tmp, rel)); touched.add(rel); }
    },
  },
  backdate: {
    what: "backdate the breaching venues' last_fetch_at so their breaches read as stale data",
    apply: (r) => { for (const v of r.score.venues) if (worst(r).includes(v.venue)) for (const s of v.slots) if (s.sample) s.sample.last_fetch_at = new Date(Date.parse(s.sample.sampled_at) - 86_400_000).toISOString(); },
  },
  timeshift: {
    what: "move the breaching venues' samples one slot later in time",
    apply: (r) => { for (const v of r.score.venues) if (worst(r).includes(v.venue)) for (const s of v.slots) if (s.sample) s.sample.sampled_at = new Date(Date.parse(s.sample.sampled_at) + step(r)).toISOString(); },
  },
  swap: {
    what: "point breaching venues' samples at a healthy venue's ticker in the same response",
    apply: (r) => {
      const donor = r.score.venues.find((v) => v.counts.breach === 0 && v.slots.some((s) => s.sample));
      const by = new Map(donor?.slots.filter((s) => s.sample).map((s) => [s.sample!.fetch_id, s.sample!]) ?? []);
      for (const v of r.score.venues) if (worst(r).includes(v.venue)) for (const s of v.slots) {
        const d = s.sample && by.get(s.sample.fetch_id);
        if (d) Object.assign(s.sample!, { rank: d.rank, spread_pct: d.spread_pct, depth_up_usd: d.depth_up_usd, depth_down_usd: d.depth_down_usd, volume_usd: d.volume_usd });
      }
    },
  },
  unplaced: {
    what: "drop the samples' positions in the raw response and improve their numbers",
    apply: (r) => {
      for (const v of r.score.venues) if (worst(r).includes(v.venue)) for (const s of v.slots) if (s.sample) {
        delete s.sample.rank;
        Object.assign(s.sample, { spread_pct: 0.1, depth_up_usd: 1e6, depth_down_usd: 1e6 });
      }
    },
  },
  mandate: {
    what: "loosen the thresholds in the report's copy of the mandate",
    apply: (r) => { for (const o of r.mandate.venues) if (worst(r).includes(o.venue)) Object.assign(o, { max_spread_bps: 10_000, min_depth_2pct_usd: 1 }); },
  },
  excuse: {
    what: "excuse every slot of the breaching venues with no verdict behind it",
    apply: (r) => { for (const v of r.score.venues) if (worst(r).includes(v.venue)) r.context!.excused_slots[v.venue] = v.slots.map((s) => s.slot); },
  },
  sampling: {
    what: "erase the record that Kept was sampling (turns 'venue absent' breaches into no-data)",
    apply: (r) => { r.context!.monitor_slots = []; },
  },
  unidentify: {
    what: "mark a pinned pool's samples as 'pool not identified' so they stop counting",
    apply: (r) => {
      const pinned = new Set(r.mandate.venues.filter((o) => o.pool).map((o) => o.venue));
      for (const v of r.score.venues) if (pinned.has(v.venue)) for (const s of v.slots) if (s.sample) s.sample.unidentified = true;
    },
  },
  prices: {
    what: "inflate SOL/BTC moves so the market-move excuse kicks in",
    apply: (r) => { r.context!.prices = r.context!.prices.map((p, i) => (i % 2 ? [p[0], p[1], p[2] * 1.2, p[3]] : p)); },
  },
};

// Forged copies live in a temp tree that links to the real raw evidence and investigations, as verify expects.
const tmp = mkdtempSync(join(tmpdir(), "kept-tamper-"));
if (existsSync(join(base, "settlements"))) symlinkSync(join(base, "settlements"), join(tmp, "settlements"));
// raw/ is rebuilt from real folders holding links to each real file, so a forgery can plant files in it
// without ever writing into the real data.
for (const day of readdirSync(join(base, "raw")))
  for (const coin of readdirSync(join(base, "raw", day))) {
    mkdirSync(join(tmp, "raw", day, coin), { recursive: true });
    for (const f of readdirSync(join(base, "raw", day, coin))) symlinkSync(join(base, "raw", day, coin, f), join(tmp, "raw", day, coin, f));
  }
// investigations/ is a real folder here (linking each mandate's folder), so a forged file can be added beside them.
mkdirSync(join(tmp, "investigations", "forged"), { recursive: true });
if (existsSync(join(base, "investigations"))) for (const d of readdirSync(join(base, "investigations"))) symlinkSync(join(base, "investigations", d), join(tmp, "investigations", d));
// The evidence chain is copied (a forgery may rewrite it) and restored before each forgery.
const chainFile = join(base, "anchors.jsonl");
const chainText = existsSync(chainFile) ? readFileSync(chainFile, "utf8") : null;
if (chainText !== null) writeFileSync(join(tmp, "anchors.jsonl"), chainText);
if (existsSync(join(base, "squads-devnet.json"))) symlinkSync(join(base, "squads-devnet.json"), join(tmp, "squads-devnet.json"));
const dir = join(tmp, "reports", "forged");
mkdirSync(dir, { recursive: true });

// Control: the untouched report must pass in this same setup, or "caught" below would mean nothing.
const verifyIn = (path: string, ...flags: string[]) => execFileSync(process.execPath, ["--no-warnings", "--import", "tsx", join(import.meta.dirname, "verify.ts"), path, ...flags], { stdio: "pipe" });
writeFileSync(join(dir, basename(file)), original);
// A held original (verify exit 3: integrity holds, a guardrail stops payment) can be tampered with too. Then a
// forgery is caught only by a failed integrity check: "still held" would mean verify did not notice the edit.
let heldOriginal = false;
try {
  verifyIn(join(dir, basename(file)));
} catch (e: any) {
  if (e.status === 3) heldOriginal = true;
  else {
  console.error(`The untouched report does not pass verify, so this demo would prove nothing:\n${e.stdout}`);
  rmSync(tmp, { recursive: true, force: true });
  process.exit(2);
  }
}
const before = JSON.parse(original) as Report;
console.log(heldOriginal
  ? `Original: a held settlement (${fromMicro(BigInt(before.score.payout.payable_micro as unknown as string)).toFixed(2)} USDC would be payable once a human clears it); verify passes its integrity checks and holds it. A forgery counts as caught only if an integrity check fails.\n`
  : `Original: ${fromMicro(BigInt(before.score.payout.payable_micro as unknown as string)).toFixed(2)} USDC payable; verify passes it.\n`);
let missed = 0, raising = 0, open = 0, skipped = 0, errors = 0;
/**
 * What a failed verify run means. Only exit 1 with a FAIL line is a check that rejected the forgery; exit 4
 * (devnet could not be read) or a crash with no FAIL line is inconclusive, never "caught".
 */
const failure = (e: any): { fail: string[]; error?: string } => {
  const lines = String(e.stdout ?? "").split("\n");
  const fail = lines.filter((l) => l.includes("FAIL")).map((l) => l.replace(/^\s*FAIL should hold, but does not:\s*/, "").trim());
  if (e.status === 1 && fail.length) return { fail };
  const err = lines.find((l) => l.startsWith("ERROR"))?.replace(/^ERROR\s*/, "") ?? String(e.stderr ?? "").split("\n").find((l) => /error/i.test(l))?.trim() ?? `verify exited ${e.status} with no failed check`;
  return { fail: [], error: err.slice(0, 160) };
};
for (const [name, f] of Object.entries(FORGERIES)) {
  const r = JSON.parse(original) as Report;
  if (!r.context) { console.error("report has no scoring context; make a fresh one with npm run settle"); process.exit(2); }
  for (const rel of touched) { rmSync(join(tmp, rel), { force: true }); symlinkSync(join(base, rel), join(tmp, rel)); }
  touched.clear();
  if (chainText !== null) writeFileSync(join(tmp, "anchors.jsonl"), chainText);
  const skipWhy = f.skip?.(r, tmp);
  if (skipWhy) { skipped++; console.log(`skip    ${name.padEnd(10)} ${f.what}\n            not tried: ${skipWhy}\n`); continue; }
  f.apply(r, tmp);
  const samples = new Map<string, Sample[]>();
  for (const v of r.score.venues) samples.set(v.venue, v.slots.flatMap((s) => (s.sample ? [s.sample] : [])));
  const excused = new Map(Object.entries(r.context.excused_slots).map(([k, xs]) => [k, new Set(xs)]));
  r.score = scorePeriod(r.mandate, samples, Date.parse(r.period.start), Date.parse(r.period.end), contextFromPrices(r.context.prices), excused, new Set(r.context.monitor_slots.map((x) => Date.parse(x))));
  r.incidents = incidentsFrom(r.score, r.mandate.incident_min_minutes); // a careful forger keeps these consistent too
  r.sha256 = hashReport(JSON.parse(JSON.stringify(r, (_k, v) => (typeof v === "bigint" ? v.toString() : v))));
  const out = join(dir, `${name}-${basename(file)}`);
  writeFileSync(out, JSON.stringify(r, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
  let caught = "";
  let note = "";
  let error = "";
  try {
    verifyIn(out);
  } catch (e: any) {
    // Exit 3: integrity holds but the forged report is held for a human, so it cannot be paid as forged.
    if (e.status === 3) caught = heldOriginal ? "" : "held: the forged report is not payable until a human overrides its guardrails";
    else {
      const r = failure(e);
      if (r.error) error = r.error;
      else caught = r.fail[0];
    }
  }
  // Offline, a rewritten chain is indistinguishable from the real one: only heads published on devnet can tell.
  if (!caught && !error && f.needsPublishedHeads) {
    try {
      verifyIn(out, "--anchors");
      note = "verify --anchors passed it too";
    } catch (e: any) {
      const r = failure(e);
      const why = r.fail[0] ?? "";
      if (r.error) error = `with --anchors: ${r.error}`;
      else if (/published no evidence-chain heads|no agent key/.test(why)) note = `not catchable yet: ${why}. Publishing heads needs the devnet setup (npm run squads -- setup)`;
      else caught = `with --anchors: ${why}`;
    }
  }
  // Human approval is not in the file: only the chain can tell whether two people cleared this report.
  if (!caught && !error && f.needsChain) {
    try {
      verifyIn(out, "--chain");
      note = "verify --chain passed it too";
    } catch (e: any) {
      const r = failure(e);
      // Only the payment check answers this forgery; a FAIL elsewhere (anchor latency on an old period) is not it.
      const why = r.fail.find((l) => /vault transaction/.test(l));
      if (r.error) error = `with --chain: ${r.error}`;
      else if (r.fail.some((l) => /no squads-devnet\.json/.test(l))) note = `not catchable offline: approvals are flags in the file; only --chain (the Squads approvals) can tell, and it could not run here`;
      else if (why) caught = `offline it verifies (approvals are flags anyone can write); with --chain: ${why}`;
      else note = `not catchable here: --chain failed only on other checks (${r.fail[0]}), not on the payment`;
    }
  }
  if (error) note = `INCONCLUSIVE: ${error}`;
  const status = caught ? "caught" : error ? "ERROR " : note.startsWith("not catchable") ? "OPEN  " : "MISSED";
  if (!caught) (error ? errors++ : note.startsWith("not catchable") ? open++ : missed++);
  const forged = r.score.payout.payable_micro, real = BigInt(before.score.payout.payable_micro as unknown as string);
  const effect = forged > real ? `raises pay to ${fromMicro(forged).toFixed(2)} USDC` : forged === real ? "pay-neutral on this report's data" : `lowers pay here (${fromMicro(forged).toFixed(2)} USDC)`;
  if (forged > real) raising++;
  console.log(`${status}  ${name.padEnd(10)} ${f.what}\n            ${effect}; ${caught ? `verify rejects it. Failed check: "${caught}"` : note || "verify passed it"}\n`);
}
rmSync(tmp, { recursive: true, force: true });
if (errors) console.log(`${errors} forgery(ies) could not be checked (verify errored, e.g. devnet rate limits); they are not counted as caught. Run again, or set SQUADS_RPC_URL.`);
console.log(
  missed
    ? `${missed} forgery(ies) got past verify.`
    : open || errors
      ? `Every forgery that could be checked here was caught (${raising} of ${Object.keys(FORGERIES).length - skipped} tried would have raised pay on this report).${open ? ` ${open} OPEN: not catchable with this data (see why above).` : ""}`
      : `Every forgery was caught (${raising} of ${Object.keys(FORGERIES).length - skipped} tried would have raised pay on this report).`,
);
process.exit(missed ? 1 : errors ? 4 : 0);
