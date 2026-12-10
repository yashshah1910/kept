/**
 * Exclusive lock files. Creating with the `wx` flag is atomic, so two processes can never both
 * believe they hold the lock. A lock left by a process that has died is taken over.
 */
import { closeSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { dirname } from "node:path";

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** Take the lock, or return the pid that holds it. */
export function tryLock(path: string): { ok: true; release: () => void } | { ok: false; holder: number } {
  mkdirSync(dirname(path), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, "wx");
      writeSync(fd, String(process.pid));
      closeSync(fd);
      return {
        ok: true,
        release: () => {
          try {
            if (Number(readFileSync(path, "utf8")) === process.pid) unlinkSync(path);
          } catch {}
        },
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      let holder = NaN;
      try {
        holder = Number(readFileSync(path, "utf8"));
      } catch {}
      if (holder === process.pid) return { ok: true, release: () => {} };
      if (Number.isFinite(holder) && holder > 0 && alive(holder)) return { ok: false, holder };
      // Stale (dead holder, or a half-written file). Move it aside under a name only we use, and only if it
      // still holds the dead pid: renaming is atomic, so of two processes taking over at once, one renames the
      // stale file and the other finds it gone (or finds the winner's live lock) instead of deleting a fresh lock.
      const aside = `${path}.stale.${process.pid}`;
      try {
        renameSync(path, aside);
        const moved = Number(readFileSync(aside, "utf8"));
        if (moved !== holder && Number.isFinite(moved) && moved > 0 && alive(moved)) {
          // We moved a fresh lock someone just took: put it back and give way.
          try { linkSync(aside, path); } catch {}
          unlinkSync(aside);
          return { ok: false, holder: moved };
        }
        unlinkSync(aside);
      } catch {}
    }
  }
  return { ok: false, holder: NaN };
}
