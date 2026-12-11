import { test } from "node:test";
import assert from "node:assert/strict";
import { needsInvestigation } from "../src/agent/loop.ts";
import { format } from "../src/agent/notify.ts";
import type { Investigation } from "../src/agent/investigate.ts";
import type { Outage } from "../src/sla/types.ts";

const at = (min: number) => new Date(Date.parse("2026-12-10T19:00:00Z") + min * 60_000).toISOString();
const inc = (endMin: number): Outage => ({ venue: "v", start: at(0), end: at(endMin), minutes: endMin, slots: endMin / 5 });
const inv = (endMin: number, error?: string): Investigation => ({
  kind: "kept.investigation", mandate_id: "t", illustrative: true, incident: inc(endMin), started_at: "", finished_at: "", model: "m",
  finding: error ? null : { classification: "mm_breach", confidence: "high", headline: "", notice_markdown: "", cause: "" },
  rendered_notice: null, rendered_headline: null, facts: [], trace: [], thinking_summaries: [],
  usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, requests: 0 }, ...(error ? { error } : {}),
});

test("agent investigates new and failed incidents, not ones already covered", () => {
  assert.equal(needsInvestigation(inc(30), null, at(30)), true);
  assert.equal(needsInvestigation(inc(30), inv(30, "auth"), at(30)), true);
  assert.equal(needsInvestigation(inc(30), inv(30), at(30)), false);
  // Investigated while a later slot was in progress: the verdict reaches past the closed slots and covers them.
  assert.equal(needsInvestigation(inc(30), inv(35), at(30)), false);
  assert.equal(needsInvestigation(inc(30), inv(35), at(30), true), false);
});

test("a verdict resolves an incident it covers, never one that grew past it or started elsewhere", async () => {
  const { covers, unresolvedIn } = await import("../src/settle/plan.ts");
  assert.equal(covers(inc(35), inc(30)), true);
  assert.equal(covers(inc(30), inc(35)), false, "the incident grew after it was investigated");
  assert.equal(covers({ start: at(5), end: at(60) }, inc(30)), false, "a different start is a different incident");
  const r = { incidents: [inc(30)], verdicts: [{ venue: "v", start: at(0), end: at(35), classification: "mm_breach", applied: false }] } as any;
  assert.equal(unresolvedIn(r), 0);
  r.verdicts[0].end = at(25);
  assert.equal(unresolvedIn(r), 1);
});

test("an open incident is re-investigated after another hour; an ended one as soon as it ends", () => {
  // Still open at the period end (incident end == period end).
  assert.equal(needsInvestigation(inc(60), inv(30), at(60)), false, "grew 30 min: wait");
  assert.equal(needsInvestigation(inc(90), inv(30), at(90)), true, "grew 60 min: re-investigate");
  // A long incident waits for half its investigated length: 6 h investigated, re-investigated after 3 h more.
  assert.equal(needsInvestigation(inc(360 + 120), inv(360), at(480)), false, "grew 2 h of a 6 h incident: wait");
  assert.equal(needsInvestigation(inc(360 + 180), inv(360), at(540)), true, "grew 3 h of a 6 h incident: re-investigate");
  // Ended before the last sample.
  assert.equal(needsInvestigation(inc(45), inv(30), at(120)), true);
});

test("notices are capped for chat limits and marked by level", () => {
  const t = format({ level: "alert", title: "T", body: "x".repeat(5000) });
  assert.ok(t.length <= 1900);
  assert.ok(t.startsWith("🔴 T"));
  assert.ok(t.endsWith("…"));
});

test("a notice retry goes only to the chat that failed", async () => {
  const { notify } = await import("../src/agent/notify.ts");
  const saved = { fetch: globalThis.fetch, tg: process.env.TELEGRAM_BOT_TOKEN, chat: process.env.TELEGRAM_CHAT_ID, hook: process.env.KEPT_WEBHOOK_URL };
  Object.assign(process.env, { TELEGRAM_BOT_TOKEN: "t", TELEGRAM_CHAT_ID: "c", KEPT_WEBHOOK_URL: "https://hook.invalid/x" });
  const calls: string[] = [];
  globalThis.fetch = (async (url: string) => {
    calls.push(String(url).includes("telegram") ? "telegram" : "webhook");
    return new Response("", { status: String(url).includes("telegram") ? 502 : 200 });
  }) as typeof fetch;
  try {
    const n = { title: "t", body: "b", level: "info" as const };
    assert.deepEqual(await notify(n, { log: false }), ["telegram"]);
    calls.length = 0;
    assert.deepEqual(await notify(n, { log: false, only: ["telegram"] }), ["telegram"]);
    assert.deepEqual(calls, ["telegram"]);
  } finally {
    globalThis.fetch = saved.fetch;
    for (const [k, v] of [["TELEGRAM_BOT_TOKEN", saved.tg], ["TELEGRAM_CHAT_ID", saved.chat], ["KEPT_WEBHOOK_URL", saved.hook]] as const)
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});

test("in a closed period, an incident that ran to the period's end is re-investigated once, then left alone", () => {
  // Investigated at 23:00 while open (end 60); the period closed with the breach still on (end 90 == period end).
  assert.equal(needsInvestigation(inc(90), inv(60), at(90), true), true, "stale verdict would block settlement");
  assert.equal(needsInvestigation(inc(90), inv(90), at(90), true), false, "covered now");
  // The same incident in the open period would wait for another hour of growth.
  assert.equal(needsInvestigation(inc(90), inv(60), at(90)), false);
});
