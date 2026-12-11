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
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import "../env.ts";
import { DATA_DIR } from "../env.ts";
import type { Report } from "../report.ts";
import { fromMicro } from "../sla/score.ts";
import { loadMandate, validateMandate } from "../sla/mandate.ts";
import type { Mandate } from "../sla/types.ts";
import { FactRegistry, fmt, renderNotice, verifyNotice, type Fact } from "./facts.ts";
import { investigationPath, MODEL, type Investigation } from "./investigate.ts";

const SYSTEM = `You are Kept's settlement adviser. Kept monitors a Solana token's market-making mandate from CoinGecko data and settles the market maker's retainer each period through a Squads multisig. This period closed, but one or more guardrails stopped Kept's agent from proposing the payment on its own, so a person must decide. Draft the brief that person reads.

For each guardrail, recommend "override" (the person reviews and passes the flag, and the payable amount shown is proposed) or "keep_holding" (nothing is paid until something changes), and say why in one or two sentences, from the evidence given. Overriding never changes the amount: unresolved incidents are already counted as breaches in it.

If the evidence shows a term of the mandate cannot be judged or met fairly (for example a venue where Kept cannot tell an exchange fault from the market maker's, period after period), you may propose one change of terms. It applies only from the next period on; past periods keep the terms they were scored under. Propose a change only when the evidence supports it, and prefer none to a weak one.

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
  amendment: (Amendment & { rationale_rendered: string; effective_from: string; current_file: string; history_file: string; before: string; after: string; already_in_force: boolean }) | null;
  facts: Fact[];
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
  // Each unresolved incident's investigation, with its facts re-registered here so Claude can cite them.
  const incidentBlocks = r.incidents.map((inc) => {
    const p = investigationPath(m, inc);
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

const briefPath = (m: Mandate, start: string) => join(DATA_DIR, "briefs", m.id, `${start.slice(0, 10)}.json`);
export const readBrief = (m: Mandate, start: string): Brief | null => {
  const p = briefPath(m, start);
  return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : null;
};

export async function draftBrief(m: Mandate, r: Report, guardrails: Array<{ flag: string; reason: string }>, client = new Anthropic()): Promise<Brief> {
  const startedAt = new Date().toISOString();
  const { facts, prompt } = briefInputs(m, r, guardrails);
  const flags = [...new Set(guardrails.map((g) => g.flag))];
  const current = loadMandate(m.id);
  let draft: BriefDraft | null = null;
  let amendment: Brief["amendment"] = null;
  // Terms change from the next UTC midnight after now, never for a period already scored.
  const effective = new Date(Math.floor(Date.now() / 86_400_000) * 86_400_000 + 86_400_000).toISOString().slice(0, 10);

  const submit = betaZodTool({
    name: "submit_brief",
    description: "Submit the decision brief once. Every figure as {{fN}}; rejected with reasons if it has a stray digit, misses a guardrail flag, or proposes an invalid change of terms.",
    inputSchema: DraftZ,
    run: async (d: BriefDraft) => {
      const errs: string[] = [];
      const texts: Array<[string, string]> = [["summary", d.summary], ...d.decisions.map((x, i) => [`decisions[${i}].reason`, x.reason] as [string, string])];
      if (d.amendment) texts.push(["amendment.rationale", d.amendment.rationale]);
      if (d.note_to_market_maker) texts.push(["note_to_market_maker", d.note_to_market_maker]);
      for (const [k, t] of texts) {
        const v = verifyNotice(t, facts);
        if (!v.ok) errs.push(`${k}: ${v.errors.join("; ")}`);
      }
      if (/\b(wintermute|gsr|dwf|keyrock|flowdesk|amber|jump|cumberland|kairon|gotbit)\b/i.test(texts.map((t) => t[1]).join(" "))) errs.push("do not name any market-making firm");
      const missing = flags.filter((fl) => !d.decisions.some((x) => x.flag === fl));
      if (missing.length) errs.push(`add a decision for ${missing.join(", ")}`);
      let amend: Brief["amendment"] = null;
      if (d.amendment) {
        // Checked against the terms the period was scored under; reported against the terms in force now.
        const a = applyAmendment(m, d.amendment);
        if (a.error) errs.push(`amendment: ${a.error}`);
        else {
          const inForce = applyAmendment(current, d.amendment);
          const alreadyInForce = d.amendment.change === "drop_venue" ? !current.venues.some((v) => v.venue === d.amendment!.venue) : !!inForce.mandate && JSON.stringify(inForce.mandate.venues) === JSON.stringify(current.venues);
          amend = {
            ...d.amendment,
            rationale_rendered: renderNotice(d.amendment.rationale, facts),
            effective_from: effective,
            current_file: `config/mandates/${m.id}.yaml`,
            history_file: `config/mandates/history/${m.id}.until-${effective}.yaml`,
            before: a.before,
            after: a.after,
            already_in_force: alreadyInForce,
          };
        }
      }
      if (errs.length) return `Rejected:\n${errs.join("\n")}`;
      draft = d;
      amendment = amend;
      return "Accepted.";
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
      tools: [submit],
      max_iterations: 4,
      messages: [{ role: "user", content: prompt }],
    });
    for await (const msg of runner) {
      usage.requests++;
      usage.input_tokens += msg.usage.input_tokens;
      usage.output_tokens += msg.usage.output_tokens;
      if (msg.stop_reason === "refusal") error = "model declined";
      if (draft) break;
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
    usage,
    ...(error ? { error } : {}),
  };
  const p = briefPath(m, r.period.start);
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, JSON.stringify(brief, null, 2));
  return brief;
}

/** The brief as markdown, for a notice or the terminal. */
export function briefMarkdown(b: Brief): string {
  if (!b.rendered) return `No brief: ${b.error ?? "unknown error"}`;
  const out = [b.rendered.summary, "", "**Decisions for a person:**", ...b.rendered.decisions.map((d) => `- \`${d.flag}\`: **${d.recommend === "override" ? "override" : "keep holding"}**. ${d.reason}`)];
  if (b.amendment) {
    const a = b.amendment;
    out.push("", `**Proposed change of terms, from ${a.effective_from}:** ${a.before} → ${a.after}. ${a.rationale_rendered}`);
    out.push(a.already_in_force ? `(Already in force in ${a.current_file}.)` : `To adopt it: copy ${a.current_file} to ${a.history_file}, then make the change in ${a.current_file}.`);
  }
  if (b.rendered.note_to_market_maker) out.push("", "**Draft note to the market maker:**", b.rendered.note_to_market_maker);
  return out.join("\n");
}
