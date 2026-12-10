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
  need(m.settlement_period_hours === undefined || (m.settlement_period_hours > 0 && (24 % m.settlement_period_hours === 0 || m.settlement_period_hours % 24 === 0)),
    "settlement_period_hours must divide a day or be whole days");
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
  if (m.loan?.wallets?.length) {
    const b58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
    for (const w of [...m.loan.wallets, ...(m.loan.allowlist ?? [])]) need(b58.test(w), `loan: ${w} is not a Solana address`);
    need(m.loan.loaned_amount > 0, "loan.loaned_amount must be > 0 when wallets are set");
    need(m.loan.floor_fraction > 0 && m.loan.floor_fraction <= 1, "loan.floor_fraction in (0,1]");
    m.loan.allowlist ??= [];
  }
  if (errs.length) throw new Error(`Invalid mandate ${m.id}:\n  - ${errs.join("\n  - ")}`);
  m.excuses ??= {};
  return m;
}

export function loadMandate(id: string): Mandate {
  const m = YAML.parse(readFileSync(join(MANDATE_DIR, `${id}.yaml`), "utf8")) as Mandate;
  return validateMandate(m);
}

export const listMandates = () => readdirSync(MANDATE_DIR).filter((f) => f.endsWith(".yaml")).map((f) => f.replace(/\.yaml$/, ""));
