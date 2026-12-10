/**
 * Exclusive lock files. Creating with the `wx` flag is atomic, so two processes can never both
 * believe they hold the lock. A lock left by a process that has died is taken over.
 */
import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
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
      // Stale (dead holder, or a half-written file): remove and try once more. A racing process may win; that is fine.
      try {
        unlinkSync(path);
      } catch {}
    }
  }
  return { ok: false, holder: NaN };
}
