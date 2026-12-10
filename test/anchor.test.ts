import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { GENESIS, chainProblems, runDigest, parseAnchorMemo, anchorMemo, type AnchorLine } from "../src/anchor.ts";
import { checkAgainstPublished, ANCHOR_LAG_MS } from "../src/settle/anchor-chain.ts";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
function chain(runs: Array<{ run: number; at: string; files: Array<[string, string]> }>): AnchorLine[] {
  let prev = GENESIS;
  return runs.map((r) => {
    const digest = runDigest(r.files.map(([raw_path, sha256]) => ({ raw_path, sha256 })));
    const l = { ...r, n: r.files.length, digest, prev, head: sha(prev + digest) };
    prev = l.head;
    return l;
  });
}
const L = chain([
  { run: 1, at: "2026-12-10T19:20:10Z", files: [["raw/a", "1"], ["raw/b", "2"]] },
  { run: 2, at: "2026-12-10T19:25:10Z", files: [["raw/c", "3"]] },
  { run: 3, at: "2026-12-10T19:30:10Z", files: [["raw/d", "4"]] },
]);

test("a consistent chain has no problems; an edited file list or a re-linked line is found", () => {
  assert.deepEqual(chainProblems(L), []);
  const edited = L.map((l) => (l.run === 2 ? { ...l, files: [["raw/c", "9"]] as Array<[string, string]> } : l));
  assert.match(chainProblems(edited)[0], /run 2: digest/);
  const dropped = [L[0], L[2]];
  assert.match(chainProblems(dropped)[0], /run 3: prev/);
});

test("runDigest does not depend on file order", () => {
  assert.equal(runDigest([{ raw_path: "a", sha256: "1" }, { raw_path: "b", sha256: "2" }]), runDigest([{ raw_path: "b", sha256: "2" }, { raw_path: "a", sha256: "1" }]));
});

test("anchor memos round-trip", () => {
  assert.deepEqual(parseAnchorMemo(anchorMemo(L[2])), { run: 3, at: L[2].at, head: L[2].head });
  assert.equal(parseAnchorMemo("kept:v1 something else"), null);
});

test("a published head anchors every run up to it if it landed in time; a rewritten chain conflicts", () => {
  const t = (iso: string, plusMs = 0) => Date.parse(iso) + plusMs;
  const pub = [{ run: 3, at: L[2].at, head: L[2].head, sig: "s", blockTime: t(L[2].at, 60_000) }];
  const ok = checkAgainstPublished(L, pub);
  assert.equal(ok.conflicts.length, 0);
  assert.ok(ok.anchored(1) && ok.anchored(3));
  // Published too late for run 1 (more than the lag after it), so run 1 is not anchored.
  const late = checkAgainstPublished(L, [{ ...pub[0], blockTime: t(L[0].at, ANCHOR_LAG_MS + 1) }]);
  assert.ok(!late.anchored(1) && late.anchored(3));
  // A rewritten chain no longer reaches the published head.
  const rewritten = chain([{ run: 1, at: L[0].at, files: [["raw/a", "X"], ["raw/b", "2"]] }, { run: 2, at: L[1].at, files: [["raw/c", "3"]] }, { run: 3, at: L[2].at, files: [["raw/d", "4"]] }]);
  const bad = checkAgainstPublished(rewritten, pub);
  assert.equal(bad.conflicts.length, 1);
  assert.ok(!bad.anchored(1));
});
