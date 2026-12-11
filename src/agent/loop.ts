/**
 * npm run agent [-- --once]
 *
 * The autonomous loop. Ninety seconds after each 5-minute collection it, for every mandate:
 *  1. scores the open period and every closed, unsettled period of the last week;
 *  2. sends Claude every incident that is new, failed before, or has run on (it re-investigates
 *     an open incident once it grows by an hour and by half its length, and once it ends), within an hourly budget;
 *  3. posts each verdict notice, each loaned-inventory alert, and each incident it cannot investigate;
 *  4. when a settlement period closes, plans it and goes through the guarded settle() path:
 *     a devnet Squads proposal when DRY_RUN=0 and nothing blocks it, otherwise a notice saying why not.
 * It never passes a human's --accept-* or --approve-* flag. State (what was already sent) lives in
 * data/agent-state.json, so a restart does not repeat notices.
 */
import { tryLock } from "../lock.ts";
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { DATA_DIR, ROOT } from "../env.ts";
import { spawn } from "node:child_process";
import { listMandates, loadMandate } from "../sla/mandate.ts";
import { buildReport, closedPeriods, currentPeriod } from "../report.ts";
import { fromMicro } from "../sla/score.ts";
import type { Mandate, Outage } from "../sla/types.ts";
import { investigate, loadInvestigation, type Investigation } from "./investigate.ts";
import { briefMarkdown, draftBrief } from "./brief.ts";
import { covers, planSettlement, readLedger } from "../settle/plan.ts";
import { settle } from "../settle/propose.ts";
import { channels, notify, type Notice } from "./notify.ts";
import { shortAddr } from "../sla/inventory.ts";
import { readAnchors } from "../anchor.ts";
import { corroborator } from "../settle/corroborate.ts";
import { loadState } from "../settle/squads.ts";

const LOG = join(DATA_DIR, "agent.log");
const STATE = join(DATA_DIR, "agent-state.json");
const LOCK = join(DATA_DIR, "agent.lock");
const INTERVAL_MS = 5 * 60_000;
const OFFSET_MS = 90_000;
const BUDGET_PER_HOUR = Number(process.env.KEPT_MAX_INVESTIGATIONS_PER_HOUR ?? 4);
const REGROW_MIN = 60;

interface State { sent: Record<string, string>; investigations: string[]; authBackoffUntil?: string; anchoredRun?: number; anchoredAt?: string; anchorFailLogAt?: string; retries?: Record<string, { attempt: number; channels: string[] }>; briefTries?: Record<string, { n: number; at: string }> }

const MAX_DELIVERY_ATTEMPTS = 6;

function log(msg: string) {
  const line = `${new Date().toISOString()} ${msg}`;
  console.log(line);
  appendFileSync(LOG, line + "\n");
}

function loadAgentState(): State {
  return existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : { sent: {}, investigations: [] };
}
function saveAgentState(s: State) {
  writeFileSync(STATE + ".tmp", JSON.stringify(s, null, 2));
  renameSync(STATE + ".tmp", STATE);
}

const hhmm = (iso: string) => iso.slice(11, 16);
const label = (m: Mandate) => `${m.symbol}${m.illustrative ? " (illustrative mandate)" : ""}`;

/** Pure: does this incident need (another) investigation? */
/**
 * In a closed period an incident can no longer grow, so any difference from the investigated one means the
 * verdict is stale and would block settlement: re-investigate it (including one that ran to the period's end).
 */
export function needsInvestigation(inc: Outage, prev: Investigation | null, periodEnd: string, closed = false): boolean {
  if (!prev || prev.error || !prev.finding) return true;
  if (covers(prev.incident, inc)) return false;
  if (closed) return true;
  const ended = inc.end < periodEnd;
  const grownMin = (Date.parse(inc.end) - Date.parse(prev.incident.end)) / 60_000;
  // An open incident is re-investigated once it has grown by an hour and by half its investigated length, so an
  // all-day breach costs about ten Opus runs, not one an hour. Settlement re-checks it when the period closes.
  return ended || grownMin >= Math.max(REGROW_MIN, prev.incident.minutes / 2);
}

const isAuthError = (e?: string) => !!e && /authentication|api[_ ]?key|401|unauthori[sz]ed|credential/i.test(e);

/**
 * A held period gets a decision brief: Claude drafts, per guardrail, whether a person should override it or keep
 * holding, and why, from the report and the investigations. Once per set of blocking reasons; a failed draft is
 * retried hourly, three times at most. The person still decides.
 */
async function briefTick(state: State, m: Mandate, plan: ReturnType<typeof planSettlement>, said: string) {
  const key = `brief:${plan.periodId}:${said}`;
  if (state.sent[key] || !plan.guardrails.length) return;
  if (state.authBackoffUntil && Date.now() < Date.parse(state.authBackoffUntil)) return;
  state.briefTries ??= {};
  const t = state.briefTries[key];
  if (t && (t.n >= 3 || Date.now() - Date.parse(t.at) < 3600_000)) return;
  log(`drafting the decision brief for held period ${plan.periodId}`);
  const b = await draftBrief(m, plan.final, plan.guardrails);
  if (b.error) {
    state.briefTries[key] = { n: (t?.n ?? 0) + 1, at: new Date().toISOString() };
    log(`decision brief for ${plan.periodId} failed (attempt ${state.briefTries[key].n} of 3): ${b.error.slice(0, 200)}`);
    return;
  }
  await send(state, key, {
    level: "warn",
    title: `${label(m)}: decision brief for the held period ${plan.final.period.start.slice(0, 10)}`,
    body: `${briefMarkdown(b)}

Drafted by Claude from the report and the investigations; a person decides.${plan.overrideCommand ? `
To clear every guardrail after review:
${plan.overrideCommand}` : ""}`,
  });
}

/** Send a notice once. A chat delivery failure is retried on later ticks (the log file gets it only once). */
async function send(state: State, key: string, n: Notice) {
  if (state.sent[key]) return;
  state.retries ??= {};
  const prev = state.retries[key];
  const attempt = (prev?.attempt ?? 0) + 1;
  // A retry goes only to the channels that failed, so a chat that got it once doesn't get it twice.
  const failures = await notify(n, { log: !prev, ...(prev ? { only: prev.channels } : {}) });
  if (failures.length && attempt < MAX_DELIVERY_ATTEMPTS) {
    state.retries[key] = { attempt, channels: failures };
    log(`notice ${key}: delivery failed (${failures.join(", ")}), attempt ${attempt} of ${MAX_DELIVERY_ATTEMPTS}; will retry`);
  } else {
    state.sent[key] = new Date().toISOString();
    delete state.retries[key];
    log(`notice ${key}${failures.length ? ` (gave up on: ${failures.join(", ")})` : ""}`);
  }
  saveAgentState(state);
}

/** An incident Kept cannot investigate right now: said once, with rule-engine figures only. */
async function openNotice(state: State, m: Mandate, inc: Outage, why: string) {
  await send(state, `open:${m.id}:${inc.venue}:${inc.start}`, {
    level: "warn",
    title: `${label(m)}: ${inc.venue} below the mandate since ${hhmm(inc.start)} UTC`,
    body: `${inc.minutes} min so far (${inc.slots} samples). ${why}. Until it is investigated it counts as unresolved and blocks settlement.`,
  });
}

async function handleIncidents(m: Mandate, incidents: Outage[], periodEnd: string, state: State, closed = false) {
  for (const inc of incidents.sort((a, b) => b.minutes - a.minutes)) {
    const prev = loadInvestigation(m, inc);
    if (!needsInvestigation(inc, prev, periodEnd, closed)) continue;
    const now = Date.now();
    state.investigations = state.investigations.filter((t) => now - Date.parse(t) < 3600_000);
    const backoff = state.authBackoffUntil && Date.parse(state.authBackoffUntil) > now;
    if (backoff || state.investigations.length >= BUDGET_PER_HOUR) {
      await openNotice(state, m, inc, backoff ? "The investigator has no Anthropic credential yet, so this incident waits for one" : "The hourly investigation budget is spent; it is queued");
      continue;
    }
    log(`investigating ${m.id} ${inc.venue} ${inc.start} → ${inc.end} (${inc.minutes} min)`);
    state.investigations.push(new Date().toISOString());
    saveAgentState(state);
    const inv = await investigate(m, inc);
    if (inv.error) {
      log(`investigation failed: ${inv.error.slice(0, 200)}`);
      if (isAuthError(inv.error)) {
        state.authBackoffUntil = new Date(Date.now() + 3600_000).toISOString();
        saveAgentState(state);
        // Once, not hourly: it is re-armed only after an investigation succeeds.
        await send(state, "noauth", {
          level: "warn",
          title: "Kept investigator: no Anthropic credential",
          body: "Incidents are detected and scored, but Claude cannot investigate them until ANTHROPIC_API_KEY is set in .env (or `ant auth login` is run). Retrying in an hour.",
        });
      }
      await openNotice(state, m, inc, isAuthError(inv.error) ? "The investigator has no Anthropic credential yet, so this incident waits for one" : "The investigation failed and will be retried");
      continue;
    }
    delete state.sent["noauth"];
    const f = inv.finding!;
    // Claude's "excused" moves money only if code corroborates it; the notice says which, so it never
    // contradicts the settlement that follows.
    const check = f.classification === "excused" ? corroborator(m)(inc) : null;
    const verdict = { mm_breach: "MM breach", excused: check?.ok ? "Excused (code check: corroborated)" : "Claude says excused; code check: not corroborated, so a human decides", needs_human: "Needs a human" }[f.classification];
    await send(state, `inv:${m.id}:${inc.venue}:${inc.start}:${inc.end}`, {
      level: f.classification === "mm_breach" ? "alert" : f.classification === "needs_human" || (check && !check.ok) ? "warn" : "info",
      title: `${label(m)}: ${inc.venue} ${hhmm(inc.start)}–${hhmm(inc.end)} UTC · ${verdict} (${f.confidence} confidence)`,
      body: `${inv.rendered_headline}\n\n${inv.rendered_notice}${check ? `\n\nCode check: ${check.basis}.` : ""}`,
    });
  }
}

/** Watchdog: if the collector's heartbeat is stale and its process is gone, start it again. */
function checkCollector() {
  const hb = join(DATA_DIR, "heartbeat.json");
  const pidf = join(DATA_DIR, "collector.pid");
  const age = existsSync(hb) ? Date.now() - Date.parse(JSON.parse(readFileSync(hb, "utf8")).finishedAt) : Infinity;
  if (age < 11 * 60_000) return;
  let alive = false;
  if (existsSync(pidf)) try { process.kill(Number(readFileSync(pidf, "utf8")), 0); alive = true; } catch {}
  if (alive) { log(`collector heartbeat is ${Math.round(age / 60_000)} min old but its process is alive; leaving it`); return; }
  log(`collector heartbeat is ${Number.isFinite(age) ? Math.round(age / 60_000) + " min old" : "missing"} and it is not running; restarting it`);
  spawn(join(ROOT, "scripts", "collector.sh"), ["start"], { detached: true, stdio: "ignore", cwd: ROOT }).unref();
}

async function tick() {
  if (process.argv.includes("--loop")) checkCollector();
  const state = loadAgentState();
  if (state.authBackoffUntil && Date.parse(state.authBackoffUntil) <= Date.now()) delete state.authBackoffUntil;
  for (const id of listMandates()) {
    let m: Mandate;
    try {
      m = loadMandate(id);
    } catch (e) {
      log(`mandate ${id}: ${(e as Error).message.split("\n")[0]}`);
      continue;
    }
    try {
      const cur = currentPeriod(m);
      const curEnd = new Date(cur.end).toISOString();
      // Each period under the terms in force for it (mandates change only from a date on).
      const mOf = (start: number) => loadMandate(id, start);
      const mCur = mOf(cur.start);
      const open = buildReport(mCur, cur.start, cur.end);
      // Every closed period not yet proposed (up to a week back), oldest first: none is forgotten when a newer one closes.
      const ledger = readLedger(m);
      const unsettled = closedPeriods(m)
        .map((p) => ({ p, mp: mOf(p.start), r: buildReport(mOf(p.start), p.start, p.end) }))
        .filter(({ r }) => ledger[`${m.id}:${r.period.start}/${r.period.end}`]?.status !== "proposed");

      // 2–3. Incidents: closed periods' first (they gate settlement), then the open period's.
      for (const { mp, r } of unsettled) await handleIncidents(mp, r.incidents, r.period.end, state, true);
      await handleIncidents(mCur, open.incidents, curEnd, state);

      // 3. Loaned-inventory alerts.
      for (const a of open.inventory?.alerts ?? []) {
        await send(state, `inventory:${m.id}:${a.kind}:${a.at}:${a.tx_hash ?? ""}`, {
          level: "alert",
          title: `${label(m)}: loaned inventory ${a.kind === "below_floor" ? "below the floor" : "sent to an undeclared address"}`,
          body:
            a.kind === "below_floor"
              ? `At ${hhmm(a.at)} UTC the loan wallets held ${Math.round(a.amount).toLocaleString("en-US")} ${m.symbol}, under the floor of ${Math.round(open.inventory!.floor).toLocaleString("en-US")}. Settlement waits for a human.`
              : `At ${hhmm(a.at)} UTC ${Math.round(a.amount).toLocaleString("en-US")} ${m.symbol} left loan wallet ${shortAddr(a.wallet)} for ${shortAddr(a.counterparty)}, which is not on the allowlist. Settlement waits for a human.${a.tx_hash ? `\nhttps://solscan.io/tx/${a.tx_hash}` : ""}`,
        });
      }

      // 4. Settle each closed, unsettled period.
      for (const { p, mp } of unsettled) {
        const plan = planSettlement(mp, p.start, p.end);
        const o = await settle(mp, plan, p.start, p.end, { dryRun: process.env.DRY_RUN !== "0" });
        const pay = fromMicro(plan.amountMicro).toFixed(2);
        // Keyed on what the notice says, so a new blocking reason is always sent and a repeat never is.
        const said = createHash("sha256").update(`${o.kind}\n${o.kind === "blocked" ? o.reasons.join("\n") : o.detail}`).digest("hex").slice(0, 16);
        await send(state, `settle:${plan.periodId}:${said}`, {
          level: o.kind === "proposed" || o.kind === "dry_run" || o.kind === "already" ? "info" : "warn",
          title: `${label(m)}: period ${plan.final.period.start.slice(0, 16)} → ${plan.final.period.end.slice(0, 16)} UTC closed: ${o.kind === "blocked" ? `blocked, needs a human (${pay} of ${m.payout.retainer_usdc} USDC would be payable)` : `${pay} of ${m.payout.retainer_usdc} USDC payable`}`,
          body: `${plan.final.score.payout.lines.join("\n")}\n\n${o.kind === "blocked" ? `Not proposed:\n- ${o.reasons.join("\n- ")}${plan.overrideCommand ? `\n\nAfter reviewing, a human can settle it with:\n${plan.overrideCommand}` : ""}` : o.detail}${o.kind === "proposed" ? `\n${o.links.join("\n")}` : ""}\n\nReport sha256 ${plan.final.sha256}`,
        });
        if (o.kind === "blocked") await briefTick(state, mp, plan, said);
        if (!state.sent[`settle-log:${plan.periodId}:${o.kind}`]) {
          log(`settle ${plan.periodId}: ${o.kind}`);
          state.sent[`settle-log:${plan.periodId}:${o.kind}`] = new Date().toISOString();
        }
      }
    } catch (e) {
      log(`tick ${id} crashed: ${(e as Error).stack?.split("\n").slice(0, 3).join(" | ")}`);
    }
  }
  await anchorTick(state);
  saveAgentState(state);
}

/**
 * Every 15 minutes (in practice the first run after that, so 15 to 20 minutes apart), and at the first run
 * after UTC midnight, publish the evidence chain's head as a devnet memo signed by the agent key. A failed
 * publish is retried on every tick. A run counts as anchored only if a head covering it lands within an
 * hour, so falling behind for 30 minutes is announced, not left to be found at settlement.
 */
const ANCHOR_EVERY_MS = 15 * 60_000; // verify --chain allows 60 min, so three missed tries still pass
async function anchorTick(state: State) {
  const last = readAnchors().at(-1);
  if (!last || (state.anchoredRun ?? 0) >= last.run) return;
  const lines = readAnchors();
  const prevAt = lines.find((l) => l.run === state.anchoredRun)?.at;
  // The first run of a new UTC day is published at once: verify --chain on the period that just closed needs a
  // head collected after its end, and should not wait for the 15-minute timer.
  const crossedMidnight = !!prevAt && prevAt.slice(0, 10) < last.at.slice(0, 10);
  if (!crossedMidnight && state.anchoredAt && Date.now() - Date.parse(state.anchoredAt) < ANCHOR_EVERY_MS) return;
  const firstUnanchored = lines.find((l) => l.run > (state.anchoredRun ?? 0));
  const behindMs = firstUnanchored ? Date.now() - Date.parse(firstUnanchored.at) : 0;
  const quietLog = (msg: string) => {
    if (state.anchorFailLogAt && Date.now() - Date.parse(state.anchorFailLogAt) < 3600_000) return;
    state.anchorFailLogAt = new Date().toISOString();
    log(msg);
  };
  if (!loadState()) {
    quietLog(`evidence chain at run ${last.run}, head ${last.head}: not published, no devnet setup yet (npm run squads -- setup)`);
    return;
  }
  try {
    const { publishAnchor } = await import("../settle/anchor-chain.ts");
    const sig = await publishAnchor(last);
    state.anchoredRun = last.run;
    state.anchoredAt = new Date().toISOString();
    delete state.anchorFailLogAt;
    delete state.sent["anchor-behind"];
    appendFileSync(join(DATA_DIR, "anchors-published.jsonl"), JSON.stringify({ run: last.run, at: last.at, head: last.head, sig }) + "\n");
    log(`evidence chain head for run ${last.run} published on devnet: ${sig}`);
  } catch (e) {
    quietLog(`publishing the evidence chain head failed (retrying every tick): ${(e as Error).message.slice(0, 200)}`);
    if (behindMs > 30 * 60_000)
      await send(state, "anchor-behind", {
        level: "warn",
        title: "Kept: evidence chain heads are not reaching devnet",
        body: `Runs since ${hhmm(firstUnanchored!.at)} UTC are not anchored yet. If none is anchored within an hour of collection, verify --chain will not accept reports that rely on them. Check the agent key's devnet SOL and SQUADS_RPC_URL.`,
      });
  }
}

let releaseLock = () => {};
function takeLock(): boolean {
  const l = tryLock(LOCK);
  if (!l.ok) return false;
  releaseLock = l.release;
  return true;
}

async function main() {
  if (!takeLock()) {
    log("another agent loop holds the lock; exiting");
    return;
  }
  process.on("exit", () => releaseLock());
  process.on("SIGINT", () => process.exit(0));
  process.on("SIGTERM", () => process.exit(0));
  log(`agent loop started pid=${process.pid}; notices to ${channels().join(", ")}; DRY_RUN=${process.env.DRY_RUN !== "0" ? 1 : 0}; budget ${BUDGET_PER_HOUR} investigations/hour`);
  if (process.argv.includes("--once")) return tick();
  for (;;) {
    await tick().catch((e) => log(`tick crashed: ${(e as Error).message}`));
    const next = Math.ceil((Date.now() - OFFSET_MS + 1000) / INTERVAL_MS) * INTERVAL_MS + OFFSET_MS;
    await new Promise((r) => setTimeout(r, next - Date.now()));
  }
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
