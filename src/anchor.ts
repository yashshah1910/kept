/**
 * Evidence anchoring: a hash chain over every collector run's raw responses.
 *
 * After each run the collector appends one line per new run to data/anchors.jsonl:
 *   { run, at, n, files: [[raw_path, sha256], ...], digest, prev, head }
 * digest = sha256 of the run's "raw_path sha256" lines (sorted), head = sha256(prev + digest).
 *
 * The chain alone proves nothing to an outsider (whoever can write files can rewrite it). What it buys:
 * once a head has been published somewhere Kept can't edit later (a devnet memo the agent posts, a chat
 * notice), no response from a run at or before it can be added, removed or changed without the chain
 * no longer reaching that head. `verify` checks cited files against the chain and the chain against
 * published heads.
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { DATA_DIR } from "./env.ts";
import { db } from "./store.ts";

export interface AnchorLine { run: number; at: string; n: number; files: Array<[string, string]>; digest: string; prev: string; head: string }

export const GENESIS = "0".repeat(64);
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/** Pure: a run's digest from its files. */
export function runDigest(files: Array<{ raw_path: string; sha256: string }>): string {
  return sha(files.map((f) => `${f.raw_path} ${f.sha256}`).sort().join("\n"));
}

export function readAnchors(dir = DATA_DIR): AnchorLine[] {
  const p = join(dir, "anchors.jsonl");
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

/** Append every run up to `throughRun` (a finished run) not yet in the chain, in run order. */
export function extendAnchors(throughRun: number): AnchorLine[] {
  const lines = readAnchors();
  const last = lines.at(-1);
  const runs = db()
    .prepare(`SELECT run_id, max(fetched_at) at, count(*) n FROM fetches WHERE run_id > ? AND run_id <= ? AND raw_path IS NOT NULL GROUP BY run_id ORDER BY run_id`)
    .all(last?.run ?? 0, throughRun) as Array<{ run_id: number; at: string; n: number }>;
  const files = db().prepare(`SELECT raw_path, sha256 FROM fetches WHERE run_id = ? AND raw_path IS NOT NULL`);
  let prev = last?.head ?? GENESIS;
  const added: AnchorLine[] = [];
  for (const r of runs) {
    const fs = files.all(r.run_id) as Array<{ raw_path: string; sha256: string }>;
    const digest = runDigest(fs);
    const line: AnchorLine = { run: r.run_id, at: r.at, n: r.n, files: fs.map((f) => [f.raw_path, f.sha256] as [string, string]), digest, prev, head: sha(prev + digest) };
    appendFileSync(join(DATA_DIR, "anchors.jsonl"), JSON.stringify(line) + "\n");
    added.push(line);
    prev = line.head;
  }
  return added;
}

/** Pure: is the chain internally consistent (each head follows from prev + digest, prev links up)? */
export function chainProblems(lines: AnchorLine[]): string[] {
  const out: string[] = [];
  let prev = GENESIS;
  for (const l of lines) {
    if (l.prev !== prev) out.push(`run ${l.run}: prev does not link to the line before`);
    if (l.digest !== runDigest(l.files.map(([raw_path, sha256]) => ({ raw_path, sha256 })))) out.push(`run ${l.run}: digest does not match its file list`);
    if (l.head !== sha(l.prev + l.digest)) out.push(`run ${l.run}: head is not sha256(prev + digest)`);
    prev = l.head;
  }
  return out;
}

/** The memo the agent posts to publish a head. */
export const anchorMemo = (l: AnchorLine) => `kept:anchor v1 run=${l.run} at=${l.at} head=${l.head}`;
export function parseAnchorMemo(m: string): { run: number; at: string; head: string } | null {
  const x = /^kept:anchor v1 run=(\d+) at=(\S+) head=([0-9a-f]{64})$/.exec(m.trim());
  return x ? { run: Number(x[1]), at: x[2], head: x[3] } : null;
}
