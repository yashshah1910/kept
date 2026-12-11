/**
 * Settlement planning: score the period, apply accepted investigation verdicts,
 * enforce the guardrails, and produce the exact amount and memo for the proposal.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, relative } from "node:path";
import { DATA_DIR } from "../env.ts";
import { addEvidence, buildReport, saveReport, type Report } from "../report.ts";
import { fromMicro, outageSlots } from "../sla/score.ts";
import type { Mandate, Outage } from "../sla/types.ts";
import { explainError, investigationPath, type Investigation } from "../agent/investigate.ts";
import { corroborator, type Corroborator } from "./corroborate.ts";

/** Pure guardrail logic, kept separate so it can be tested without a database. */
export interface VerdictInput { incident: Outage; investigation: Investigation | null }

export function verdictOverrides(m: Mandate, items: VerdictInput[], corroborate?: Corroborator) {
  const excused = new Map<string, Set<string>>();
  const unresolved: Array<{ venue: string; start: string; reason: string }> = [];
  const applied: NonNullable<Report["verdicts"]> = [];
  for (const { incident, investigation: inv } of items) {
    const file = relative(DATA_DIR, investigationPath(m, incident));
    if (!inv || inv.error || !inv.finding) {
      unresolved.push({ venue: incident.venue, start: incident.start, reason: explainError(inv?.error) ?? "not investigated yet" });
      continue;
    }
    const c = inv.finding.classification;
    // Snapshot the investigation under its own hash, so a later re-investigation (which rewrites the
    // incident's file) can never change what this report points at. Stale verdicts are cited too.
    const { file: snap, sha256 } = snapshotInvestigation(m, incident, file);
    // A verdict covers the incident as it was when investigated. If the breach ran on, the newer part is
    // unreviewed. An investigation reaching past this window (made while a later slot was in progress) covers it.
    if (!covers(inv.incident, incident)) {
      unresolved.push({ venue: incident.venue, start: incident.start, reason: `the incident ran on to ${incident.end} after it was investigated (to ${inv.incident.end})` });
      applied.push({ venue: incident.venue, start: inv.incident.start, end: inv.incident.end, classification: c, applied: false, file: snap, ...(sha256 ? { sha256 } : {}), note: "stale: incident grew" });
      continue;
    }
    if (c === "needs_human") unresolved.push({ venue: incident.venue, start: incident.start, reason: "investigator asked for a human decision" });
    let apply = c === "excused";
    let note: string | undefined;
    let corroboration: { ok: boolean; basis: string; fetch_ids: number[] } | undefined;
    if (apply && corroborate) {
      const k = corroborate(incident);
      note = k.basis;
      corroboration = { ok: k.ok, basis: k.basis, fetch_ids: k.fetch_ids ?? [] };
      if (!k.ok) {
        apply = false;
        unresolved.push({ venue: incident.venue, start: incident.start, reason: `excused verdict not corroborated by stored data: ${k.basis}` });
      }
    }
    if (apply) {
      const set = excused.get(incident.venue) ?? new Set<string>();
      for (const s of outageSlots(inv.incident, m.sample_interval_min)) set.add(s);
      excused.set(incident.venue, set);
    }
    applied.push({ venue: incident.venue, start: inv.incident.start, end: inv.incident.end, classification: c, applied: apply, file: snap, ...(sha256 ? { sha256 } : {}), ...(note ? { note } : {}), ...(corroboration ? { corroboration } : {}) });
  }
  return { excused, unresolved, applied };
}

/** Copy an incident's investigation file to by-hash/<sha256>.json and cite that immutable copy. */
function snapshotInvestigation(m: Mandate, incident: Outage, file: string): { file: string; sha256?: string } {
  const p = investigationPath(m, incident);
  if (!existsSync(p)) return { file };
  const body = readFileSync(p);
  const sha256 = createHash("sha256").update(body).digest("hex");
  const abs = join(DATA_DIR, "investigations", m.id, "by-hash", `${sha256}.json`);
  if (!existsSync(abs) && process.env.KEPT_REPLAY !== "1") {
    mkdirSync(dirname(abs), { recursive: true });
    copyFileSync(p, abs);
  }
  return { file: relative(DATA_DIR, abs), sha256 };
}

/** Share of the retainer by which verdicts moved the payout. */
export function reclassShift(basePayable: bigint, finalPayable: bigint, retainerMicro: bigint): number {
  if (retainerMicro === 0n) return 0;
  const d = finalPayable > basePayable ? finalPayable - basePayable : basePayable - finalPayable;
  return Number(d) / Number(retainerMicro);
}

export const RECLASS_LIMIT = 0.1;

/**
 * Pure: the guardrails a report trips, each with the human flag that overrides it. Settlement is blocked
 * by every one whose flag is not in the report's `approvals`; verify applies the same rule to the report.
 */
export function requiredApprovals(m: Mandate, final: Report, unresolved: number, shift: number): Array<{ flag: string; reason: string }> {
  const out: Array<{ flag: string; reason: string }> = [];
  if (unresolved) out.push({ flag: "--accept-unresolved", reason: `${unresolved} incident(s) unresolved; investigate them or pass --accept-unresolved to settle with them counted as breaches.` });
  if (final.score.payout.basis === "insufficient_evidence")
    out.push({ flag: "--accept-thin-evidence", reason: `evidence coverage is below the mandate minimum; a human must review it and pass --accept-thin-evidence (pay would be the lower of the default and the measured amount).` });
  const inv = final.inventory;
  if (inv && inv.slots && inv.covered / inv.slots < m.payout.min_coverage)
    out.push({ flag: "--accept-inventory", reason: `loaned-inventory balances were read in only ${inv.covered} of ${inv.slots} slots, below the ${Math.round(m.payout.min_coverage * 100)}% minimum; a human must review and pass --accept-inventory.` });
  const invAlerts = inv?.alerts.length ?? 0;
  if (invAlerts) out.push({ flag: "--accept-inventory", reason: `${invAlerts} loaned-inventory alert(s) in the period (balance under the floor or a large transfer off the allowlist); a human must review them and pass --accept-inventory.` });
  if (shift > RECLASS_LIMIT) out.push({ flag: "--approve-reclass", reason: `investigation verdicts move the payout by ${(shift * 100).toFixed(1)}% of the retainer (limit ${RECLASS_LIMIT * 100}%); a human must pass --approve-reclass.` });
  return out;
}

/** Pure: does an investigated incident cover all of this one (same start, ending no earlier)? */
export function covers(investigated: { start: string; end: string }, incident: { start: string; end: string }): boolean {
  return investigated.start === incident.start && Date.parse(investigated.end) >= Date.parse(incident.end);
}

/** Pure: incidents in a report with no resolving verdict (an applied 'excused' or an 'mm_breach'). */
export function unresolvedIn(r: Report): number {
  const ok = (r.verdicts ?? []).filter((v) => v.classification === "mm_breach" || (v.classification === "excused" && v.applied));
  return r.incidents.filter((i) => !ok.some((v) => v.venue === i.venue && covers(v, i))).length;
}

export interface Plan {
  periodId: string;
  base: Report;
  final: Report;
  reportPath: string;
  amountMicro: bigint;
  memo: string;
  shift: number;
  unresolved: Array<{ venue: string; start: string; reason: string }>;
  blocked: string[];
  /** The guardrails tripped with no override, each with the flag a human would pass. */
  guardrails: Array<{ flag: string; reason: string }>;
  /** A human's settle command overriding every guardrail tripped, if any. */
  overrideCommand?: string;
}

export function planSettlement(m: Mandate, start: number, end: number, opts: { approveReclass?: boolean; acceptUnresolved?: boolean; acceptInventory?: boolean; acceptThinEvidence?: boolean } = {}): Plan {
  const base = buildReport(m, start, end);
  const items: VerdictInput[] = base.incidents.map((incident) => {
    const p = investigationPath(m, incident);
    return { incident, investigation: existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as Investigation) : null };
  });
  const { excused, unresolved, applied } = verdictOverrides(m, items, corroborator(m));
  const final = buildReport(m, start, end, excused);
  final.verdicts = applied;
  // Human overrides are part of the hashed report (and so of the on-chain memo's hash), never implicit.
  const flags = { approveReclass: "--approve-reclass", acceptUnresolved: "--accept-unresolved", acceptInventory: "--accept-inventory", acceptThinEvidence: "--accept-thin-evidence" } as const;
  final.approvals = (Object.keys(flags) as Array<keyof typeof flags>).filter((k) => opts[k]).map((k) => flags[k]);
  addEvidence(final, applied.flatMap((v) => v.corroboration?.fetch_ids ?? []));
  const reportPath = saveReport(final);
  const retainer = base.score.payout.payable_micro + base.score.payout.withheld_micro;
  const shift = reclassShift(base.score.payout.payable_micro, final.score.payout.payable_micro, retainer);
  const missing = requiredApprovals(m, final, unresolved.length, shift).filter((x) => !final.approvals!.includes(x.flag));
  const blocked = missing.map((x) => x.reason);
  /** The human's command that would override every guardrail this period trips (after reviewing them). */
  const overrideCommand = missing.length ? `DRY_RUN=0 npm run settle -- ${m.id} --period ${final.period.start.slice(0, 10)} ${[...new Set(missing.map((x) => x.flag))].join(" ")}` : undefined;
  const periodId = `${m.id}:${final.period.start}/${final.period.end}`;
  const amountMicro = final.score.payout.payable_micro;
  const memo = `kept:v1 ${periodId} pay=${fromMicro(amountMicro).toFixed(6)} sha256=${final.sha256}`;
  return { periodId, base, final, reportPath, amountMicro, memo, shift, unresolved, blocked, guardrails: missing, overrideCommand };
}

// ---- ledger: one proposal per period ----------------------------------------

export interface LedgerEntry { periodId: string; status?: "pending" | "proposed"; amountMicro: string; reportSha256: string; transactionIndex: string; proposal: string; createSig: string; proposalSig: string; at: string }

const ledgerPath = (m: Mandate) => join(DATA_DIR, "settlements", `${m.id}.json`);

export function readLedger(m: Mandate): Record<string, LedgerEntry> {
  const p = ledgerPath(m);
  return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : {};
}

export function writeLedger(m: Mandate, e: LedgerEntry, opts: { replace?: boolean } = {}) {
  const l = readLedger(m);
  if (l[e.periodId] && !opts.replace) throw new Error(`period ${e.periodId} already has proposal #${l[e.periodId].transactionIndex}`);
  l[e.periodId] = e;
  mkdirSync(join(DATA_DIR, "settlements"), { recursive: true });
  // Write then rename, so a crash never leaves a half-written ledger.
  const tmp = `${ledgerPath(m)}.tmp`;
  writeFileSync(tmp, JSON.stringify(l, null, 2));
  renameSync(tmp, ledgerPath(m));
}
