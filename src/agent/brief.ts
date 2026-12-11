/**
 * Decision brief for a held settlement period. When a period closes and a guardrail stops the agent from
 * proposing payment, a person has to decide. Claude drafts what they need: for each guardrail, whether to
 * override it or keep holding, and why; optionally a change to the mandate's terms from the next period on;
 * and optionally a note to the market maker. The person still decides: the brief only recommends.
 *
 * The same grounding as the investigator applies: every figure is a fact reference ({{fN}}) that code fills
 * from the report and the investigations, and a draft with a stray digit is rejected. A proposed change of
 * terms is a structured edit that code applies to the current mandate and validates; Claude never writes YAML.
 */
import Anthropic from "@anthropic-ai/sdk";
import { betaZodTool } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import "../env.ts";
import { DATA_DIR, ROOT } from "../env.ts";
import type { Report } from "../report.ts";
import { fromMicro } from "../sla/score.ts";
import { loadMandate, validateMandate } from "../sla/mandate.ts";
import type { Mandate } from "../sla/types.ts";
import { FactRegistry, NAMES_A_FIRM, fmt, renderNotice, verifyNotice, type Fact } from "./facts.ts";
import { investigationPath, MODEL, type Investigation } from "./investigate.ts";

const SYSTEM = `You are Kept's settlement adviser. Kept monitors a Solana token's market-making mandate from CoinGecko data and settles the market maker's retainer each period through a Squads multisig. This period closed, but one or more guardrails stopped Kept's agent from proposing the payment on its own, so a person must decide. Draft the brief that person reads.

For each guardrail, recommend "override" (the person reviews and passes the flag, and the payable amount shown is proposed) or "keep_holding" (nothing is paid until something changes), and say why in one or two sentences, from the evidence given. Overriding never changes the amount: unresolved incidents are already counted as breaches in it.

If the evidence shows a term of the mandate cannot be judged or met fairly (for example a venue where Kept cannot tell an exchange fault from the market maker's, period after period), you may propose one change of terms. Before proposing one, call venue_record for that venue to see its verdicts across every period Kept has investigated; one period alone is rarely enough. It applies only from the next period on; past periods keep the terms they were scored under. Propose a change only when the evidence supports it, and prefer none to a weak one.

You may draft a short note to the market maker when the period shows a shortfall that is theirs to fix.

Rules (strict, enforced by code):
- Every figure, date, time, count, amount and percentage must be a fact reference written exactly as {{fN}}, from the facts listed. Never type a digit, and never write a quantity in words. The phrases "±2%", "24h" and "1h" are allowed.
- Do not name or guess any market-making firm, and do not allege intent.
- Be brief and concrete. The person decides; you recommend.
Call submit_brief once. If it is rejected, fix what it says and call again.`;

const DecisionZ = z.object({
  flag: z.string().describe("The guardrail's override flag, e.g. --accept-unresolved"),
  recommend: z.enum(["override", "keep_holding"]),
  reason: z.string().describe("One or two sentences; figures only as {{fN}}"),
});
const AmendmentZ = z.object({
  venue: z.string().describe("A venue id from the mandate, e.g. poloniex:KMNO/USDT"),
  change: z.enum(["drop_venue", "set_max_spread_bps", "set_min_depth_2pct_usd"]),
  value: z.number().positive().optional().describe("The new threshold, for set_* changes only"),
  rationale: z.string().describe("Why, from the evidence; figures only as {{fN}}"),
});
const DraftZ = z.object({
  summary: z.string().describe("Two to four sentences: what happened this period and what you recommend overall"),
  decisions: z.array(DecisionZ),
  amendment: AmendmentZ.nullable().describe("At most one change of terms, or null"),
  note_to_market_maker: z.string().nullable().describe("A short note for the market maker, or null"),
});
export type BriefDraft = z.infer<typeof DraftZ>;
export type Amendment = z.infer<typeof AmendmentZ>;

export interface Brief {
  kind: "kept.brief";
  mandate_id: string;
  period: { start: string; end: string };
  report_sha256: string;
  started_at: string;
  finished_at: string;
  model: string;
  guardrails: Array<{ flag: string; reason: string }>;
  draft: BriefDraft | null;
  rendered: { summary: string; decisions: Array<{ flag: string; recommend: string; reason: string }>; note_to_market_maker: string | null } | null;
  amendment: (Amendment & { rationale_rendered: string; effective_from: string; current_file: string; history_file: string; history_exists: boolean; before: string; after: string; already_in_force: boolean }) | null;
  facts: Fact[];
  /** The tools Claude called, in order: what it looked up before advising. */
  trace: Array<{ tool: string; input: unknown; outcome: string; at: string }>;
  usage: { input_tokens: number; output_tokens: number; requests: number };
  error?: string;
}

/** Pure: apply one change of terms to a mandate. Returns the new mandate, or why the change is invalid. */
export function applyAmendment(m: Mandate, a: Amendment): { mandate?: Mandate; before: string; after: string; error?: string } {
  const i = m.venues.findIndex((v) => v.venue === a.venue);
  if (i < 0) return { before: "", after: "", error: `venue ${a.venue} is not in the mandate` };
  const line = (v: Mandate["venues"][number]) => `${v.venue}: spread at most ${fmt.pct(v.max_spread_bps / 100)}, at least ${fmt.usd(v.min_depth_2pct_usd)} within ±2% each side`;
  const before = line(m.venues[i]);
  const next: Mandate = structuredClone(m);
  if (a.change === "drop_venue") next.venues.splice(i, 1);
  else {
    if (a.value === undefined) return { before, after: "", error: `${a.change} needs a value` };
    if (a.change === "set_max_spread_bps") next.venues[i].max_spread_bps = Math.round(a.value);
    else next.venues[i].min_depth_2pct_usd = Math.round(a.value);
  }
  try {
    validateMandate(next);
  } catch (e) {
    return { before, after: "", error: (e as Error).message };
  }
  return { mandate: next, before, after: a.change === "drop_venue" ? "(removed from the mandate)" : line(next.venues[i]) };
}

/** Register the period's figures and the unresolved incidents' investigation facts; build the prompt. */
export function briefInputs(m: Mandate, r: Report, guardrails: Array<{ flag: string; reason: string }>) {
  const facts = new FactRegistry();
  const c = (note: string) => ({ kind: "computed" as const, note });
  const p = r.score.payout;
  const f = {
    start: facts.add("period start", r.period.start, fmt.time(r.period.start), c("report")),
    end: facts.add("period end", r.period.end, fmt.time(r.period.end), c("report")),
    retainer: facts.add("retainer", p.retainer_usdc, `${p.retainer_usdc.toFixed(2)} USDC`, c(`mandate ${m.id}`)),
    payable: facts.add("payable if cleared", Number(fromMicro(BigInt(p.payable_micro))), `${fromMicro(BigInt(p.payable_micro)).toFixed(2)} USDC`, c("report payout")),
    withheld: facts.add("withheld", Number(fromMicro(BigInt(p.withheld_micro))), `${fromMicro(BigInt(p.withheld_micro)).toFixed(2)} USDC`, c("report payout")),
    uptime: r.score.uptime === null ? null : facts.add("weighted uptime", r.score.uptime * 100, fmt.pct(r.score.uptime * 100), c("report score")),
    target: facts.add("uptime for full pay", m.payout.full_at * 100, fmt.pct(m.payout.full_at * 100), c(`mandate ${m.id}`)),
    coverage: facts.add("evidence coverage", r.score.coverage * 100, fmt.pct(r.score.coverage * 100), c("report score")),
    minCoverage: facts.add("minimum evidence coverage", m.payout.min_coverage * 100, fmt.pct(m.payout.min_coverage * 100), c(`mandate ${m.id}`)),
  };
  const venueLines = r.score.venues.map((v) => {
    const ob = m.venues.find((o) => o.venue === v.venue);
    const up = v.uptime === null ? "no scorable samples" : `uptime {{${facts.add(`${v.venue} uptime`, v.uptime * 100, fmt.pct(v.uptime * 100), c("report score"))}}}`;
    const cov = `coverage {{${facts.add(`${v.venue} coverage`, v.coverage * 100, fmt.pct(v.coverage * 100), c("report score"))}}}`;
    const obl = ob ? `obligation: spread at most {{${facts.add(`${v.venue} max spread`, ob.max_spread_bps / 100, fmt.pct(ob.max_spread_bps / 100), c(`mandate ${m.id}`))}}}, depth at least {{${facts.add(`${v.venue} min ±2% depth`, ob.min_depth_2pct_usd, fmt.usd(ob.min_depth_2pct_usd), c(`mandate ${m.id}`))}}} each side` : "";
    return `- ${v.venue}: ${up}, ${cov}; ${obl}`;
  });
  // Each incident's investigation, as the report cites it (its by-hash copy, so a later re-investigation of the
  // same incident cannot change what the brief is about), with its facts re-registered here so Claude can cite them.
  const incidentBlocks = r.incidents.map((inc) => {
    const cited = (r.verdicts ?? []).find((x) => x.venue === inc.venue && x.start === inc.start)?.file;
    const p = cited && existsSync(join(DATA_DIR, cited)) ? join(DATA_DIR, cited) : investigationPath(m, inc);
    const inv = existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as Investigation) : null;
    const s = facts.add(`${inc.venue} incident start`, inc.start, fmt.time(inc.start), c("rule engine"));
    const e = facts.add(`${inc.venue} incident end`, inc.end, fmt.time(inc.end), c("rule engine"));
    const d = facts.add(`${inc.venue} incident duration`, inc.minutes, fmt.minutes(inc.minutes), c("rule engine"));
    const v = (r.verdicts ?? []).find((x) => x.venue === inc.venue && x.start === inc.start);
    if (!inv?.finding) return `- ${inc.venue}, {{${s}}} to {{${e}}} ({{${d}}}): not investigated${inv?.error ? ` (${inv.error.slice(0, 120)})` : ""}.`;
    const map = new Map<string, string>();
    for (const x of inv.facts) map.set(x.id, facts.add(`${inc.venue}: ${x.label}`, x.value, x.display, x.source));
    const remap = (t: string) => t.replace(/\{\{(f\d+)\}\}/g, (_, id) => (map.has(id) ? `{{${map.get(id)}}}` : "(fact missing)"));
    return `- ${inc.venue}, {{${s}}} to {{${e}}} ({{${d}}}): Claude's verdict ${inv.finding.classification} (${inv.finding.confidence} confidence)${v && !v.applied && v.note ? `, ${v.note}` : ""}. Cause: ${inv.finding.cause}.\n  Notice:\n  ${remap(inv.finding.notice_markdown).replace(/\n/g, "\n  ")}`;
  });
  const inv = r.inventory;
  const invLine = inv
    ? `Loaned inventory: balances read in {{${facts.add("inventory slots read", inv.covered, fmt.int(inv.covered), c("report inventory"))}}} of {{${facts.add("inventory slots", inv.slots, fmt.int(inv.slots), c("report inventory"))}}} slots; alerts: {{${facts.add("inventory alerts", inv.alerts.length, fmt.int(inv.alerts.length), c("report inventory"))}}}.`
    : "No loaned inventory in this mandate.";
  const prompt = `Held settlement period (mandate "${m.name}"${m.illustrative ? ", illustrative terms applied to real CoinGecko data" : ""}), {{${f.start}}} to {{${f.end}}}.
Retainer {{${f.retainer}}}; payable if a person clears the guardrails {{${f.payable}}}, withheld {{${f.withheld}}}.
Weighted uptime ${f.uptime ? `{{${f.uptime}}}` : "not measurable"} (full pay at {{${f.target}}}); evidence coverage {{${f.coverage}}} (minimum {{${f.minCoverage}}}).

Venues:
${venueLines.join("\n")}

Incidents of thirty minutes or more, with the investigator's findings:
${incidentBlocks.join("\n") || "- none"}

${invLine}

Guardrails that stopped the agent (flag: reason as the agent logged it):
${guardrails.map((g) => `- ${g.flag}: ${g.reason}`).join("\n")}

Draft the brief and call submit_brief. Include one decision per guardrail flag listed.`;
  return { facts, prompt };
}

/** Briefs are kept per report (<date>.<report sha16>.json); <date>.json is a copy of the latest. */
const briefDir = (m: Mandate) => join(DATA_DIR, "briefs", m.id);
export const readBrief = (m: Mandate, start: string, reportSha?: string): Brief | null => {
  const p = join(briefDir(m), reportSha ? `${start.slice(0, 10)}.${reportSha.slice(0, 16)}.json` : `${start.slice(0, 10)}.json`);
  return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : null;
};

/** Pure: every investigated incident on one venue across periods, oldest first, from the investigation files. */
export function venueRecord(m: Mandate, venue: string): Investigation[] {
  const dir = join(DATA_DIR, "investigations", m.id);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")) as Investigation)
    .filter((x) => x.incident?.venue === venue && x.finding)
    .sort((a, b) => Date.parse(a.incident.start) - Date.parse(b.incident.start));
}

export async function draftBrief(m: Mandate, r: Report, guardrails: Array<{ flag: string; reason: string }>, client = new Anthropic()): Promise<Brief> {
  const startedAt = new Date().toISOString();
  const { facts, prompt } = briefInputs(m, r, guardrails);
  const flags = [...new Set(guardrails.map((g) => g.flag))];
  const current = loadMandate(m.id);
  let draft: BriefDraft | null = null;
  let amendment: Brief["amendment"] = null;
  // Terms change from the next UTC midnight after now, never for a period already scored.
  const effective = new Date(Math.floor(Date.now() / 86_400_000) * 86_400_000 + 86_400_000).toISOString().slice(0, 10);

  const trace: Brief["trace"] = [];
  /** Validate a draft: fact references, a decision per flag, no firm names, a change of terms code can apply. */
  const check = (d: BriefDraft): { errs: string[]; amend: Brief["amendment"] } => {
    const errs: string[] = [];
    const texts: Array<[string, string]> = [["summary", d.summary], ...d.decisions.map((x, i) => [`decisions[${i}].reason`, x.reason] as [string, string])];
    if (d.amendment) texts.push(["amendment.rationale", d.amendment.rationale]);
    if (d.note_to_market_maker) texts.push(["note_to_market_maker", d.note_to_market_maker]);
    for (const [k, t] of texts) {
      const v = verifyNotice(t, facts);
      if (!v.ok) errs.push(`${k}: ${v.errors.join("; ")}`);
    }
    if (NAMES_A_FIRM.test(texts.map((t) => t[1]).join(" "))) errs.push("do not name any market-making firm");
    const missing = flags.filter((fl) => !d.decisions.some((x) => x.flag === fl));
    if (missing.length) errs.push(`add a decision for ${missing.join(", ")}`);
    let amend: Brief["amendment"] = null;
    if (d.amendment) {
      const a = d.amendment;
      // The change is made to the terms in force now (config/mandates/<id>.yaml), never to a past period's.
      const inCurrent = current.venues.some((v) => v.venue === a.venue);
      const alreadyDropped = a.change === "drop_venue" && !inCurrent && m.venues.some((v) => v.venue === a.venue);
      const applied = alreadyDropped ? applyAmendment(m, a) : applyAmendment(current, a);
      if (applied.error) errs.push(`amendment: ${applied.error}${!inCurrent ? " (it is not in the terms in force now)" : ""}`);
      else {
        const historyFile = `config/mandates/history/${m.id}.until-${effective}.yaml`;
        amend = {
          ...a,
          rationale_rendered: renderNotice(a.rationale, facts),
          effective_from: effective,
          current_file: `config/mandates/${m.id}.yaml`,
          history_file: historyFile,
          history_exists: existsSync(join(ROOT, historyFile)),
          before: applied.before,
          after: applied.after,
          already_in_force: alreadyDropped || (!!applied.mandate && JSON.stringify(applied.mandate.venues) === JSON.stringify(current.venues)),
        };
      }
    }
    return { errs, amend };
  };

  const submit = betaZodTool({
    name: "submit_brief",
    description: "Submit the decision brief once. Every figure as {{fN}}; rejected with reasons if it has a stray digit, misses a guardrail flag, or proposes an invalid change of terms.",
    inputSchema: DraftZ,
    run: async (d: BriefDraft) => {
      const { errs, amend } = check(d);
      trace.push({ tool: "submit_brief", input: d, outcome: errs.length ? `rejected: ${errs.join("; ")}` : "accepted", at: new Date().toISOString() });
      if (errs.length) return `Rejected:\n${errs.join("\n")}`;
      draft = d;
      amendment = amend;
      return "Accepted.";
    },
  });

  const record = betaZodTool({
    name: "venue_record",
    description: "Every investigated incident on one venue across all periods Kept has data for: when, how long, and the investigator's verdict and cause. Use it before proposing a change of terms for that venue.",
    inputSchema: z.object({ venue: z.string().describe('Venue id, e.g. "poloniex:KMNO/USDT"') }),
    run: async ({ venue }: { venue: string }) => {
      const xs = venueRecord(m, venue);
      trace.push({ tool: "venue_record", input: { venue }, outcome: `${xs.length} incident(s)`, at: new Date().toISOString() });
      if (!xs.length) return JSON.stringify({ venue, incidents: [], note: "No investigated incidents on this venue." });
      return JSON.stringify({
        venue,
        in_terms_now: current.venues.some((v) => v.venue === venue),
        incidents: xs.map((x) => ({
          start: `{{${facts.add(`${venue} incident start`, x.incident.start, fmt.time(x.incident.start), { kind: "computed", note: `investigation of ${x.incident.start}` })}}}`,
          end: `{{${facts.add(`${venue} incident end`, x.incident.end, fmt.time(x.incident.end), { kind: "computed", note: `investigation of ${x.incident.start}` })}}}`,
          duration: `{{${facts.add(`${venue} incident duration`, x.incident.minutes, fmt.minutes(x.incident.minutes), { kind: "computed", note: "rule engine" })}}}`,
          verdict: x.finding!.classification,
          confidence: x.finding!.confidence,
          cause: x.finding!.cause,
        })),
      });
    },
  });

  const usage = { input_tokens: 0, output_tokens: 0, requests: 0 };
  let error: string | undefined;
  try {
    const runner = client.beta.messages.toolRunner({
      model: MODEL,
      max_tokens: 8000,
      thinking: { type: "adaptive", display: "summarized" },
      system: SYSTEM,
      tools: [record, submit],
      max_iterations: 6,
      messages: [{ role: "user", content: prompt }],
    });
    outer: for await (const msg of runner) {
      usage.requests++;
      usage.input_tokens += msg.usage.input_tokens;
      usage.output_tokens += msg.usage.output_tokens;
      if (msg.stop_reason === "refusal") error = "model declined";
      // Accept a valid submission here, so no further request is sent just for Claude's sign-off. A rejected
      // one is left to the runner, which runs the tool and sends Claude the reasons.
      for (const b of msg.content) {
        if (b.type !== "tool_use" || b.name !== "submit_brief") continue;
        const parsed = DraftZ.safeParse(b.input);
        if (!parsed.success) continue;
        const { errs, amend } = check(parsed.data);
        if (errs.length) continue;
        draft = parsed.data;
        amendment = amend;
        trace.push({ tool: "submit_brief", input: parsed.data, outcome: "accepted", at: new Date().toISOString() });
        break outer;
      }
    }
  } catch (e) {
    error = e instanceof Anthropic.APIError ? `Claude API error ${e.status}: ${e.message}` : (e as Error).message;
  }
  const d = draft as BriefDraft | null;
  if (!d && !error) error = "the adviser finished without an accepted brief";
  const brief: Brief = {
    kind: "kept.brief",
    mandate_id: m.id,
    period: { start: r.period.start, end: r.period.end },
    report_sha256: r.sha256!,
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    model: MODEL,
    guardrails,
    draft: d,
    rendered: d
      ? {
          summary: renderNotice(d.summary, facts),
          decisions: d.decisions.map((x) => ({ flag: x.flag, recommend: x.recommend, reason: renderNotice(x.reason, facts) })),
          note_to_market_maker: d.note_to_market_maker ? renderNotice(d.note_to_market_maker, facts) : null,
        }
      : null,
    amendment,
    facts: facts.all(),
    trace,
    usage,
    ...(error ? { error } : {}),
  };
  const dir = briefDir(m);
  mkdirSync(dir, { recursive: true });
  const p = join(dir, `${r.period.start.slice(0, 10)}.${r.sha256!.slice(0, 16)}.json`);
  writeFileSync(p, JSON.stringify(brief, null, 2));
  copyFileSync(p, join(dir, `${r.period.start.slice(0, 10)}.json`));
  return brief;
}

/** The brief as markdown, for a notice or the terminal. */
export function briefMarkdown(b: Brief): string {
  if (!b.rendered) return `No brief: ${b.error ?? "unknown error"}`;
  const out = [b.rendered.summary, "", "**Decisions for a person:**", ...b.rendered.decisions.map((d) => `- \`${d.flag}\`: **${d.recommend === "override" ? "override" : "keep holding"}**. ${d.reason}`)];
  if (b.amendment) {
    const a = b.amendment;
    out.push("", `**Proposed change of terms, from ${a.effective_from}:** ${a.before} → ${a.after}. ${a.rationale_rendered}`);
    out.push(
      a.already_in_force
        ? `(Already in force in ${a.current_file}.)`
        : a.history_exists
          ? `To adopt it: make the change in ${a.current_file} only. The terms until ${a.effective_from} are already kept in ${a.history_file}.`
          : `To adopt it: copy ${a.current_file} to ${a.history_file} (so earlier periods keep their terms), then make the change in ${a.current_file}.`,
    );
  }
  if (b.rendered.note_to_market_maker) out.push("", "**Draft note to the market maker:**", b.rendered.note_to_market_maker);
  return out.join("\n");
}
