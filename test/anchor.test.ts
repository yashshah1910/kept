import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { CHAIN_VERSION, GENESIS, chainProblems, headOf, runDigest, parseAnchorMemo, anchorMemo, type AnchorLine } from "../src/anchor.ts";
import { checkAgainstPublished, ANCHOR_LAG_MS } from "../src/settle/anchor-chain.ts";

function chain(runs: Array<{ run: number; at: string; files: Array<[string, string]> }>): AnchorLine[] {
  let prev = GENESIS;
  return runs.map((r) => {
    const digest = runDigest(r.files.map(([raw_path, sha256]) => ({ raw_path, sha256 })));
    const l = { v: CHAIN_VERSION, ...r, n: r.files.length, digest, prev, head: headOf(prev, r.run, r.at, digest) };
    prev = l.head;
    return l;
  });
}
const f = (hhmmss: string, coin = "kamino") => `raw/2026-12-10/${coin}/${hhmmss}-tickers_p1.json.gz`;
const L = chain([
  { run: 1, at: "2026-12-10T19:20:10.123Z", files: [[f("192005"), "1"], [f("192010", "pyth"), "2"]] },
  { run: 2, at: "2026-12-10T19:25:10.500Z", files: [[f("192510"), "3"]] },
  { run: 3, at: "2026-12-10T19:30:10.000Z", files: [[f("193010"), "4"]] },
]);

test("a consistent chain has no problems; an edited file list or a re-linked line is found", () => {
  assert.deepEqual(chainProblems(L), []);
  const edited = L.map((l) => (l.run === 2 ? { ...l, files: [[f("192510"), "9"]] as Array<[string, string]> } : l));
  assert.match(chainProblems(edited)[0], /run 2: digest/);
  const dropped = [L[0], L[2]];
  assert.match(chainProblems(dropped)[0], /run 3: prev/);
  // Renumbering or restamping a line changes its head, and a restamp must also match the file names.
  assert.ok(chainProblems(L.map((l) => (l.run === 3 ? { ...l, run: 1_000_003 } : l))).some((x) => /head is not/.test(x)));
  const restamped = chain([{ run: 1, at: "2026-12-14T10:00:00.000Z", files: [[f("192005"), "1"]] }]);
  assert.ok(chainProblems(restamped).some((x) => /latest file's time/.test(x)));
  assert.ok(chainProblems(chain([{ run: 2, at: L[1].at, files: L[1].files }, { run: 1, at: L[0].at, files: L[0].files }])).some((x) => /increase/.test(x)));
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
  const rewritten = chain([{ run: 1, at: L[0].at, files: [[f("192005"), "X"], [f("192010", "pyth"), "2"]] }, { run: 2, at: L[1].at, files: L[1].files }, { run: 3, at: L[2].at, files: L[2].files }]);
  const bad = checkAgainstPublished(rewritten, pub);
  assert.equal(bad.conflicts.length, 1);
  assert.ok(!bad.anchored(1));
  // Renumbered past every published run, then given a fresh head: the old head's run is now missing, a conflict.
  const renumbered = chain(rewritten.map((l) => ({ run: l.run + 1_000_000, at: l.at, files: l.files })));
  const fresh = { run: 1_000_003, at: L[2].at, head: renumbered[2].head, sig: "t", blockTime: t(L[2].at, ANCHOR_LAG_MS * 50) };
  const r2 = checkAgainstPublished(renumbered, [...pub, fresh]);
  assert.equal(r2.conflicts.length, 1);
  assert.ok(!r2.anchored(1_000_001), "published days later: not anchored in time");
});

test("a chain cut short before a head published after the period ended does not pass", () => {
  const t = (iso: string, plusMs = 0) => Date.parse(iso) + plusMs;
  const periodEnd = Date.parse("2026-12-10T19:30:00Z");
  // Honest heads at runs 2 and 3 (run 3 collected after the period's end).
  const pub = [
    { run: 2, at: L[1].at, head: L[1].head, sig: "a", blockTime: t(L[1].at, 60_000) },
    { run: 3, at: L[2].at, head: L[2].head, sig: "b", blockTime: t(L[2].at, 60_000) },
  ];
  assert.deepEqual(checkAgainstPublished(L, pub, periodEnd).conflicts, []);
  assert.ok(checkAgainstPublished(L, pub, periodEnd).reachesEnd);
  // Forger: edit run 2, stop the chain there, sign a head for the forged run 2.
  const cut = chain([{ run: 1, at: L[0].at, files: L[0].files }, { run: 2, at: L[1].at, files: [[f("192510"), "EDITED"]] }]);
  const forgedHead = { run: 2, at: L[1].at, head: cut[1].head, sig: "c", blockTime: t(L[1].at, 120_000) };
  const res = checkAgainstPublished(cut, [...pub, forgedHead], periodEnd);
  assert.ok(res.conflicts.some((c) => c.run === 3), "run 3's head is missing from the cut chain");
  assert.ok(!res.reachesEnd);
});
