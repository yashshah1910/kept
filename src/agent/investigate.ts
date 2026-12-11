/**
 * Incident investigator: Claude (Messages API tool runner) looks into one breach
 * run, using only the tools in tools.ts, and returns a classification plus a
 * notice whose every figure is a reference to stored CoinGecko evidence.
 */
import Anthropic from "@anthropic-ai/sdk";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import "../env.ts";
import { DATA_DIR } from "../env.ts";
import type { Mandate, Outage } from "../sla/types.ts";
import { FactRegistry, NAMES_A_FIRM, fmt, renderNotice, verifyNotice, type Fact } from "./facts.ts";
import { buildTools, FindingZ, type Finding, type TraceStep } from "./tools.ts";

export const MODEL = "claude-opus-5-5";

const SYSTEM = `You are Kept's incident investigator. Kept monitors a Solana token's market-making mandate: on each listed venue the market maker must keep the bid-ask spread under a maximum and keep at least a minimum of order-book depth within ±2% of mid on both sides. Kept samples CoinGecko every 5 minutes; its rule engine has found a run of samples where one venue was below those thresholds. Your job is to decide, from evidence, how that run should count toward the market maker's pay.

Classify the incident as exactly one of:
- excused: the cause is outside the market maker's control under the mandate, mainly that the exchange itself was degraded (many unrelated tokens on that exchange were missing, stale or much wider than their usual at the same time). The scorer has already removed slots where SOL or BTC moved past the mandate's threshold and slots with no fresh CoinGecko data where the mandate excuses that, so the slots in this incident are outside those. An 'excused' verdict moves money only if exchange_across_tokens' code_check holds; when it does not, say so and prefer needs_human over excused.
- mm_breach: the shortfall is specific to this venue and token, the exchange was otherwise working, and no excuse in the mandate applies.
- needs_human: the evidence conflicts or is missing, so a person must decide. In particular: if other tokens on the same exchange also had wide or empty books during the incident but code_check does not hold (they were like that before too, or there is no baseline to compare), the cause could be the exchange as much as the market maker, so classify needs_human and say what a person should check.

How to work:
- Start with the venue's own history, then check the same exchange across other tokens, the token across its other venues, and market context. Check news and the exchange profile when they could change the answer. Use dex_pools for DEX venues.
- Be fair to both sides. A thin book on one small exchange while the same token is deep elsewhere is still a breach of that venue's obligation unless an excuse applies.
- Every figure in the notice must describe the incident window itself. Use venue_history's *_in_incident fields; series points marked in_incident: false are context from before or after, so if you cite one, say when it was.
- Compare SOL and BTC with the mandate's one-hour threshold using largest_one_hour_move_in_incident, not the net move over a long incident.
- If the prompt gives a verdict on the same breach in the previous period, stay consistent with it unless the evidence has changed, and say what changed if you differ.
- Then call submit_finding once.

Rules for the notice (strict, enforced by code):
- Every figure, date, time, count and percentage must be a fact reference written exactly as {{fN}}, copied from tool results. Never type a digit yourself, and never write a quantity in words ("three", "half", "twice", "double"): cite the fact. The phrases "±2%", "24h" and "1h" are allowed as plain text.
- Do not name, guess or imply any market-making firm, and do not allege intent. Say "the venue was below the mandate's thresholds", not that someone cheated.
- Write for the token team's finance lead: 80 to 180 words of markdown, bold allowed, bullets start with "-", no headings. Cover what happened, what you checked, why it is or is not excused, and the recommended next step.`;

/** An investigation error in words a reader can act on (the raw SDK text stays in the file's `error`). */
export function explainError(e: string | undefined): string | undefined {
  if (!e) return e;
  if (/authentication|api[_ ]?key|401|unauthori[sz]ed|credential/i.test(e))
    return "The investigator has no Anthropic credential yet: run `ant auth login` or set ANTHROPIC_API_KEY. The incident stays unresolved until it is investigated.";
  if (/model declined/.test(e)) return `Claude declined to investigate (${e}). A human must decide this incident.`;
  return e;
}

export interface Investigation {
  kind: "kept.investigation";
  mandate_id: string;
  illustrative: boolean;
  incident: Outage;
  started_at: string;
  finished_at: string;
  model: string;
  finding: Finding | null;
  rendered_notice: string | null;
  rendered_headline: string | null;
  facts: Fact[];
  trace: TraceStep[];
  thinking_summaries: string[];
  usage: { input_tokens: number; output_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens?: number; requests: number };
  error?: string;
}

export const investigationPath = (m: Mandate, inc: Outage) =>
  join(DATA_DIR, "investigations", m.id, `${inc.venue.replace(/[^A-Za-z0-9]+/g, "_")}_${inc.start.replace(/[:.]/g, "")}.json`);

/** The verdict on the same venue's breach in the previous period, when this incident continues it. */
export function priorVerdict(m: Mandate, inc: Outage): Investigation | null {
  const dir = join(DATA_DIR, "investigations", m.id);
  if (!existsSync(dir)) return null;
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".json")) continue;
    try {
      const x = JSON.parse(readFileSync(join(dir, f), "utf8")) as Investigation;
      if (x.incident?.venue === inc.venue && x.incident.end === inc.start && x.finding) return x;
    } catch {}
  }
  return null;
}

export function loadInvestigation(m: Mandate, inc: Outage): Investigation | null {
  const p = investigationPath(m, inc);
  return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : null;
}

export async function investigate(m: Mandate, inc: Outage, client = new Anthropic()): Promise<Investigation> {
  const facts = new FactRegistry();
  const trace: TraceStep[] = [];
  let finding: Finding | null = null;
  const startedAt = new Date().toISOString();

  const onFinding = (f: Finding): string | null => {
    const errs: string[] = [];
    for (const [k, text] of [["headline", f.headline], ["notice_markdown", f.notice_markdown], ["cause", f.cause]] as const) {
      const v = verifyNotice(text, facts);
      if (!v.ok) errs.push(`${k}: ${v.errors.join("; ")}`);
    }
    if (NAMES_A_FIRM.test(f.notice_markdown + f.headline)) errs.push("do not name any market-making firm");
    if (errs.length) return errs.join("\n");
    finding = f;
    return null;
  };

  const tools = buildTools({ mandate: m, incident: inc, facts, trace, onFinding });
  const ob = m.venues.find((v) => v.venue === inc.venue)!;
  const fStart = facts.add("incident start", inc.start, fmt.time(inc.start), { kind: "computed", note: "rule engine" });
  const fEnd = facts.add("incident end", inc.end, fmt.time(inc.end), { kind: "computed", note: "rule engine" });
  const fDur = facts.add("incident duration", inc.minutes, fmt.minutes(inc.minutes), { kind: "computed", note: "rule engine: wall-clock minutes from the first breach slot to the end of the last; no-data slots inside the run count, ok slots end it" });
  const fSpread = facts.add("mandate max spread", ob.max_spread_bps / 100, fmt.pct(ob.max_spread_bps / 100), { kind: "computed", note: `mandate ${m.id}` });
  const fDepth = facts.add("mandate min ±2% depth each side", ob.min_depth_2pct_usd, fmt.usd(ob.min_depth_2pct_usd), { kind: "computed", note: `mandate ${m.id}` });
  const fOutage = facts.add("mandate longest allowed outage", m.max_outage_min, fmt.minutes(m.max_outage_min), { kind: "computed", note: `mandate ${m.id}` });

  // An incident that starts at a period boundary may be the continuation of a breach in the previous period.
  const prev = priorVerdict(m, inc);
  const prevLine = prev
    ? `- this continues a breach on the same venue in the previous settlement period (${prev.incident.start} to ${prev.incident.end}), which was classified ${prev.finding!.classification} (${prev.finding!.confidence} confidence): "${prev.finding!.cause}".`
    : "";
  const prompt = `Incident to investigate (mandate "${m.name}"${m.illustrative ? ", illustrative terms applied to real CoinGecko data" : ""}):
- token: ${m.symbol} (CoinGecko id ${m.coin_id}, Solana mint ${m.mint})
- venue: ${inc.venue}
- below thresholds from {{${fStart}}} to {{${fEnd}}}, total {{${fDur}}}
- obligation on this venue: spread at most {{${fSpread}}}, at least {{${fDepth}}} within ±2% on each side
- mandate's longest allowed single outage: {{${fOutage}}}
- mandate excuses: ${m.excuses.market_move_pct_1h !== undefined ? "SOL or BTC moving at least the threshold in market_context within an hour" : "no market-move excuse"}; stale CoinGecko data is ${m.excuses.stale_is_excused ? "excused" : "treated as missing evidence"}.
${prevLine}
Fact ids in braces above can be cited directly. Investigate, then call submit_finding.`;

  const usage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, requests: 0 };
  const thinking: string[] = [];
  let error: string | undefined;
  try {
    const runner = client.beta.messages.toolRunner({
      model: MODEL,
      max_tokens: 16000,
      thinking: { type: "adaptive", display: "summarized" },
      output_config: { effort: "high" },
      // Refusal fallback: on a policy decline the API re-runs the request on another model.
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      cache_control: { type: "ephemeral" },
      thread: false,
      max_iterations: 14,
      system: SYSTEM,
      tools,
      messages: [{ role: "user", content: prompt }],
    });
    outer: for await (const msg of runner) {
      usage.requests++;
      usage.input_tokens += msg.usage.input_tokens;
      usage.output_tokens += msg.usage.output_tokens;
      usage.cache_read_input_tokens += msg.usage.cache_read_input_tokens ?? 0;
      usage.cache_creation_input_tokens += msg.usage.cache_creation_input_tokens ?? 0;
      for (const b of msg.content) if (b.type === "thinking" && b.thinking) thinking.push(b.thinking);
      if (msg.stop_reason === "refusal") error = `model declined (${msg.stop_details?.category ?? "no category"})`;
      // A valid finding is accepted here, so no request is sent only for Claude's sign-off. A rejected one is
      // left to the runner, which runs submit_finding and sends Claude the reasons.
      for (const b of msg.content) {
        if (b.type !== "tool_use" || b.name !== "submit_finding") continue;
        const parsed = FindingZ.safeParse(b.input);
        if (!parsed.success || onFinding(parsed.data) !== null) continue;
        trace.push({ tool: "submit_finding", input: parsed.data, output: "accepted", at: new Date().toISOString() });
        break outer;
      }
    }
  } catch (e) {
    error = e instanceof Anthropic.APIError ? `Claude API error ${e.status}: ${e.message}` : (e as Error).message;
  }
  const f = finding as Finding | null;
  if (!f && !error) error = "the investigator finished without submitting a finding";

  const inv: Investigation = {
    kind: "kept.investigation",
    mandate_id: m.id,
    illustrative: m.illustrative,
    incident: inc,
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    model: MODEL,
    finding: f,
    rendered_notice: f ? renderNotice(f.notice_markdown, facts) : null,
    rendered_headline: f ? renderNotice(f.headline, facts) : null,
    facts: facts.all(),
    trace,
    thinking_summaries: thinking,
    usage,
    ...(error ? { error } : {}),
  };
  const p = investigationPath(m, inc);
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, JSON.stringify(inv, null, 2));
  return inv;
}
