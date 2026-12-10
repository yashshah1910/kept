import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";

export const ROOT = resolve(import.meta.dirname, "..");

/** Load ROOT/.env into process.env without overriding variables already set. */
export function loadEnv(): void {
  const p = resolve(ROOT, ".env");
  if (!existsSync(p)) return;
  for (const line of readFileSync(p, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    const [, k, raw] = m;
    const v = raw.replace(/^["']|["']$/g, "");
    if (process.env[k] === undefined && v !== "") process.env[k] = v;
  }
}
loadEnv();

export const DATA_DIR = resolve(process.env.KEPT_DATA_DIR ?? resolve(ROOT, "data"));
