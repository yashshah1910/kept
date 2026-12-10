import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import YAML from "yaml";
import { ROOT } from "../env.ts";
import type { Mandate } from "./types.ts";

export const MANDATE_DIR = join(ROOT, "config/mandates");

export function validateMandate(m: Mandate): Mandate {
  const errs: string[] = [];
  const need = (c: unknown, msg: string) => { if (!c) errs.push(msg); };
  need(m.id && /^[a-z0-9-]+$/.test(m.id), "id must be lowercase letters, digits and dashes");
  need(m.coin_id, "coin_id is required");
  need(m.sample_interval_min > 0, "sample_interval_min must be > 0");
  need(Array.isArray(m.venues) && m.venues.length > 0, "at least one venue");
  for (const v of m.venues ?? []) {
    need(v.max_spread_bps > 0, `${v.venue}: max_spread_bps must be > 0`);
    need(v.min_depth_2pct_usd >= 0, `${v.venue}: min_depth_2pct_usd must be >= 0`);
    need((v.weight ?? 1) > 0, `${v.venue}: weight must be > 0`);
  }
  need(new Set((m.venues ?? []).map((v) => v.venue)).size === (m.venues ?? []).length, "venues must be unique");
  const p = m.payout ?? ({} as Mandate["payout"]);
  need(p.retainer_usdc > 0, "payout.retainer_usdc must be > 0");
  need(p.full_at > p.zero_at && p.full_at <= 1 && p.zero_at >= 0, "payout: 0 <= zero_at < full_at <= 1");
  need(p.min_coverage >= 0 && p.min_coverage <= 1, "payout.min_coverage in [0,1]");
  need(p.default_fraction >= 0 && p.default_fraction <= 1, "payout.default_fraction in [0,1]");
  if (errs.length) throw new Error(`Invalid mandate ${m.id}:\n  - ${errs.join("\n  - ")}`);
  m.excuses ??= {};
  return m;
}

export function loadMandate(id: string): Mandate {
  const m = YAML.parse(readFileSync(join(MANDATE_DIR, `${id}.yaml`), "utf8")) as Mandate;
  return validateMandate(m);
}

export const listMandates = () => readdirSync(MANDATE_DIR).filter((f) => f.endsWith(".yaml")).map((f) => f.replace(/\.yaml$/, ""));
