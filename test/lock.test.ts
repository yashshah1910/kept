import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tryLock } from "../src/lock.ts";

test("a lock held by a live process is refused; a dead holder's lock is taken over; release removes it", () => {
  const dir = mkdtempSync(join(tmpdir(), "kept-lock-"));
  const p = join(dir, "x.lock");
  writeFileSync(p, String(process.ppid)); // the test runner: alive
  const held = tryLock(p);
  assert.equal(held.ok, false);
  writeFileSync(p, "2147483646"); // no such process
  const mine = tryLock(p);
  assert.equal(mine.ok, true);
  if (mine.ok) mine.release();
  assert.equal(existsSync(p), false);
});
