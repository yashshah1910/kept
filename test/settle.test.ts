import { test } from "node:test";
import assert from "node:assert/strict";
import { reclassShift, verdictOverrides } from "../src/settle/plan.ts";
import { exchangeWideShare } from "../src/settle/corroborate.ts";
import * as report from "../src/report.ts";
import { outageSlots, scorePeriod } from "../src/sla/score.ts";
import { paymentInstructions, proposalTransaction, MEMO_PROGRAM_ID } from "../src/settle/squads.ts";
import type { Mandate, Outage, Sample } from "../src/sla/types.ts";
import type { Investigation } from "../src/agent/investigate.ts";
import { Keypair } from "@solana/web3.js";

const T0 = Date.parse("2026-12-10T00:00:00Z");
const MIN = 60_000;
const m: Mandate = {
  id: "t", name: "t", illustrative: true, coin_id: "c", symbol: "C", mint: "x", sample_interval_min: 5,
  venues: [{ venue: "v", max_spread_bps: 50, min_depth_2pct_usd: 1000 }],
  uptime_target: 0.95, max_outage_min: 60, freshness_max_min: 30, incident_min_minutes: 30, excuses: {},
  payout: { retainer_usdc: 1000, full_at: 0.95, zero_at: 0.8, min_coverage: 0.9, default_fraction: 0.5 },
};
const out: Outage = { venue: "v", start: new Date(T0 + 30 * MIN).toISOString(), end: new Date(T0 + 60 * MIN).toISOString(), minutes: 30, slots: 6 };
const inv = (classification: "excused" | "mm_breach" | "needs_human", error?: string): Investigation => ({
  kind: "kept.investigation", mandate_id: "t", illustrative: true, incident: out, started_at: "", finished_at: "", model: "m",
  finding: error ? null : { classification, confidence: "high", headline: "", notice_markdown: "", cause: "" },
  rendered_notice: null, rendered_headline: null, facts: [], trace: [], thinking_summaries: [],
  usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, requests: 0 }, ...(error ? { error } : {}),
});

test("outage slots cover [start, end) on the sample grid", () => {
  assert.equal(outageSlots(out, 5).length, 6);
  assert.equal(outageSlots(out, 5)[0], out.start);
});

test("only an 'excused' verdict excuses slots; missing, failed and needs_human are unresolved", () => {
  assert.equal(verdictOverrides(m, [{ incident: out, investigation: inv("excused") }]).excused.get("v")!.size, 6);
  const r = verdictOverrides(m, [
    { incident: out, investigation: inv("mm_breach") },
    { incident: out, investigation: inv("needs_human") },
    { incident: out, investigation: null },
    { incident: out, investigation: inv("excused", "api down") },
  ]);
  assert.equal(r.excused.size, 0);
  assert.equal(r.unresolved.length, 3);
  assert.deepEqual(r.applied.map((a) => a.classification), ["mm_breach", "needs_human"]);
});

test("excused verdict turns breach slots into excused ones and lifts the payout", () => {
  const samples: Sample[] = Array.from({ length: 24 }, (_, i) => {
    const at = new Date(T0 + i * 5 * MIN + 1000).toISOString();
    const bad = i >= 6 && i < 12;
    return { venue: "v", sampled_at: at, last_fetch_at: at, spread_pct: bad ? 2 : 0.1, depth_up_usd: 5000, depth_down_usd: 5000, volume_usd: 1e5, is_stale: false };
  });
  const map = new Map([["v", samples]]);
  const base = scorePeriod(m, map, T0, T0 + 120 * MIN);
  const { excused } = verdictOverrides(m, [{ incident: out, investigation: inv("excused") }]);
  const fin = scorePeriod(m, map, T0, T0 + 120 * MIN, undefined, excused);
  assert.equal(base.venues[0].counts.breach, 6);
  assert.equal(fin.venues[0].counts.breach, 0);
  assert.equal(fin.venues[0].counts.excused, 6);
  assert.equal(base.payout.payable_micro, 0n, "75% uptime pays nothing");
  assert.equal(fin.payout.payable_micro, 1_000_000_000n);
  assert.equal(reclassShift(base.payout.payable_micro, fin.payout.payable_micro, 1_000_000_000n), 1);
});

test("reclassification shift is symmetric and safe on a zero retainer", () => {
  assert.equal(reclassShift(100n, 50n, 1000n), 0.05);
  assert.equal(reclassShift(50n, 100n, 1000n), 0.05);
  assert.equal(reclassShift(1n, 2n, 0n), 0);
});

test("payment instructions: transferChecked from the vault then a memo, with exact micro amount", () => {
  const pk = () => Keypair.generate().publicKey.toBase58();
  const s = { cluster: "devnet" as const, programId: pk(), multisig: pk(), vault: pk(), vaultIndex: 0, threshold: 2, members: [], usdcMint: pk(), usdcLabel: "", vaultAta: pk(), payee: pk(), payeeAta: pk(), createdAt: "" };
  const [xfer, memo] = paymentInstructions(s, 380_952_000n, "kept:v1 test");
  assert.equal(xfer.keys[0].pubkey.toBase58(), s.vaultAta);
  assert.equal(xfer.keys[2].pubkey.toBase58(), s.payeeAta);
  assert.equal(xfer.keys[3].pubkey.toBase58(), s.vault);
  assert.equal(xfer.data.readBigUInt64LE(1), 380_952_000n);
  assert.equal(xfer.data[9], 6, "decimals");
  assert.ok(memo.programId.equals(MEMO_PROGRAM_ID));
  assert.equal(memo.data.toString(), "kept:v1 test");
});

test("the vault transaction and its proposal go in one transaction that fits Solana's size limit", () => {
  const pk = () => Keypair.generate().publicKey.toBase58();
  const s = { cluster: "devnet" as const, programId: pk(), multisig: pk(), vault: pk(), vaultIndex: 0, threshold: 2, members: [], usdcMint: pk(), usdcLabel: "", vaultAta: pk(), payee: pk(), payeeAta: pk(), createdAt: "" };
  const agent = Keypair.generate();
  // The real memo: period id, amount and the report hash.
  const memo = `kept:v1 kmno-illustrative:2026-12-12T00:00:00.000Z/2026-12-13T00:00:00.000Z pay=1000.000000 sha256=${"ab".repeat(32)}`;
  const tx = proposalTransaction(s, agent.publicKey, 12n, Keypair.generate().publicKey.toBase58(), 1_000_000_000n, memo);
  assert.equal(tx.instructions.length, 2, "vaultTransactionCreate and proposalCreate together");
  tx.sign(agent);
  const size = tx.serialize().length;
  assert.ok(size <= 1232, `serialized ${size} bytes`);
});

test("a verdict on an incident that has since grown is stale: unresolved and not applied", () => {
  const grown: Outage = { ...out, end: new Date(T0 + 90 * MIN).toISOString(), minutes: 60, slots: 12 };
  const r = verdictOverrides(m, [{ incident: grown, investigation: inv("excused") }]);
  assert.equal(r.excused.size, 0);
  assert.equal(r.unresolved.length, 1);
  assert.match(r.unresolved[0].reason, /ran on/);
  assert.equal(r.applied[0].applied, false);
});

test("an excused verdict moves money only when the code-side check corroborates it", () => {
  const no = verdictOverrides(m, [{ incident: out, investigation: inv("excused") }], () => ({ ok: false, basis: "only 0 of 3 other tokens degraded" }));
  assert.equal(no.excused.size, 0);
  assert.match(no.unresolved[0].reason, /not corroborated/);
  const yes = verdictOverrides(m, [{ incident: out, investigation: inv("excused") }], () => ({ ok: true, basis: "3 of 4 degraded" }));
  assert.equal(yes.excused.get("v")!.size, 6);
  assert.equal(yes.applied[0].note, "3 of 4 degraded");
  // mm_breach never needs corroboration and never excuses.
  const br = verdictOverrides(m, [{ incident: out, investigation: inv("mm_breach") }], () => { throw new Error("not called"); });
  assert.equal(br.unresolved.length, 0);
});

test("exchange-wide degradation: stale, missing or 2x-wide tokens count; tokens without a baseline do not", () => {
  const w = (before: number[], during: Array<[number | null, boolean]>): import("../src/settle/corroborate.ts").TokenWindow => ({ before, during: during.map(([spread_pct, is_stale]) => ({ spread_pct, is_stale })) });
  const r = exchangeWideShare(new Map([
    ["a", w([0.2, 0.2], [[0.5, false]])], // 2.5x wider: degraded
    ["b", w([0.2], [[0.25, false]])], // normal
    ["c", w([0.3], [[0.3, true]])], // stale: degraded
    ["d", { ...w([0.3], []), missing: 1 }], // fetched during the window, exchange not listed: degraded
    ["f", w([0.3], [])], // not fetched during the window at all: no evidence, ignored
    ["e", w([], [[9, false]])], // no baseline: ignored
  ]));
  assert.deepEqual(r, { share: 0.75, degraded: 3, total: 4 });
});

test("settlement periods align to UTC midnight", () => {
  const { periodAt } = report;
  const t = Date.parse("2026-12-10T19:42:00Z");
  assert.deepEqual(periodAt({ ...m, settlement_period_hours: 24 }, t), { start: Date.parse("2026-12-10T00:00:00Z"), end: Date.parse("2026-12-11T00:00:00Z") });
  assert.deepEqual(periodAt({ ...m, settlement_period_hours: 6 }, t), { start: Date.parse("2026-12-10T18:00:00Z"), end: Date.parse("2026-12-11T00:00:00Z") });
  assert.equal(periodAt(m, t).end - periodAt(m, t).start, 24 * 3600_000, "default is daily");
});

test("a token that was not trading on the exchange before the incident is not counted as degraded by its absence", () => {
  const r = exchangeWideShare(new Map([
    ["old", { before: [0.2], recent: false, during: [], missing: 1 }], // last seen hours ago: absence says nothing
    ["live", { before: [0.2], recent: true, during: [], missing: 1 }], // seen in the last hour, gone now: degraded
  ]));
  assert.deepEqual(r, { share: 0.5, degraded: 1, total: 2 });
});

test("corroboration reads raw responses the same way for the agent and for verify", async () => {
  const { windowsFromResponses, decide } = await import("../src/settle/corroborate.ts");
  const t = (id: string, spread: number, stale = false) => ({ base: id.toUpperCase(), target: "USDT", market: { name: "Foo", identifier: "foo", has_trading_incentive: false }, bid_ask_spread_percentage: spread, is_stale: stale } as any);
  const at = (min: number) => new Date(Date.parse("2026-12-10T12:00:00Z") + min * 60_000).toISOString();
  const start = Date.parse(at(0)), end = Date.parse(at(30));
  const resp = (coin: string, min: number, spread: number) => ({ coin, fetched_at: at(min), page: 1, tickers: [t(coin, spread)] });
  const responses = ["a", "b", "c", "d"].flatMap((c, i) => [resp(c, -30, 0.2), resp(c, -10, 0.2), resp(c, 10, i < 2 ? 0.9 : 0.2)]);
  const w = windowsFromResponses("foo", responses, start, end, 5);
  assert.equal(w.size, 4);
  assert.equal(decide("foo", w).ok, true, "2 of 4 tokens at least twice as wide: half, with four others");
  const fewer = windowsFromResponses("foo", responses.filter((r) => r.coin !== "c" && r.coin !== "d"), start, end, 5);
  assert.equal(decide("foo", fewer).ok, false, "two other tokens are not enough");
});

test("a token Kept failed to fetch during the incident is no evidence; one fetched without the exchange is", async () => {
  const { windowsFromResponses } = await import("../src/settle/corroborate.ts");
  const tk = (coin: string) => ({ base: coin.toUpperCase(), target: "USDT", market: { name: "Foo", identifier: "foo", has_trading_incentive: false }, bid_ask_spread_percentage: 0.2, is_stale: false } as any);
  const at = (min: number) => new Date(Date.parse("2026-12-10T12:00:00Z") + min * 60_000).toISOString();
  const responses = [
    { coin: "a", fetched_at: at(-10), page: 1, tickers: [tk("a")] }, // a: no response during the window
    { coin: "b", fetched_at: at(-10), page: 1, tickers: [tk("b")] },
    { coin: "b", fetched_at: at(10), page: 1, tickers: [] }, // b: fetched, exchange gone
  ];
  const w = windowsFromResponses("foo", responses, Date.parse(at(0)), Date.parse(at(30)), 5);
  assert.equal(w.get("a")?.missing ?? 0, 0);
  assert.equal(w.get("b")?.missing, 1);
  assert.deepEqual(exchangeWideShare(w), { share: 1, degraded: 1, total: 1 });
});

test("one missing run per token over a long incident is not exchange-wide degradation", async () => {
  const { windowsFromResponses, decide } = await import("../src/settle/corroborate.ts");
  const tk = (coin: string) => ({ base: coin.toUpperCase(), target: "USDT", market: { name: "Foo", identifier: "foo", has_trading_incentive: false }, bid_ask_spread_percentage: 0.2, is_stale: false } as any);
  const at = (min: number) => new Date(Date.parse("2026-12-10T12:00:00Z") + min * 60_000).toISOString();
  // Four tokens over a 60-minute incident (12 runs); each misses the exchange in exactly one run.
  const responses = ["a", "b", "c", "d"].flatMap((c, i) => [
    { coin: c, fetched_at: at(-10), page: 1, tickers: [tk(c)] },
    ...Array.from({ length: 12 }, (_, k) => ({ coin: c, fetched_at: at(k * 5 + 1), page: 1, tickers: k === i * 3 ? [] : [tk(c)] })),
  ]);
  const w = windowsFromResponses("foo", responses, Date.parse(at(0)), Date.parse(at(60)), 5);
  assert.equal(w.get("a")?.runs, 12);
  assert.equal(decide("foo", w).ok, false, "a blip each is not degradation");
  // Missing in half the runs is.
  const half = responses.map((r) => (Date.parse(r.fetched_at) >= Date.parse(at(30)) && r.coin !== "d" ? { ...r, tickers: [] } : r));
  assert.equal(decide("foo", windowsFromResponses("foo", half, Date.parse(at(0)), Date.parse(at(60)), 5)).ok, true);
});

test("a token that is usually stale on the exchange is not degraded by being stale again", async () => {
  const { windowsFromResponses, exchangeWideShare } = await import("../src/settle/corroborate.ts");
  const tk = (coin: string, stale: boolean) => ({ base: coin.toUpperCase(), target: "USDT", market: { name: "Foo", identifier: "foo", has_trading_incentive: false }, bid_ask_spread_percentage: 0.2, is_stale: stale } as any);
  const at = (min: number) => new Date(Date.parse("2026-12-10T12:00:00Z") + min * 60_000).toISOString();
  // Stale in every other run, before and during.
  const responses = Array.from({ length: 24 }, (_, k) => ({ coin: "a", fetched_at: at((k - 12) * 5 + 1), page: 1, tickers: [tk("a", k % 2 === 0)] }));
  const w = windowsFromResponses("foo", responses, Date.parse(at(0)), Date.parse(at(60)), 5);
  assert.equal(exchangeWideShare(w).degraded, 0);
  // Never stale before, stale in half the incident: degraded.
  const fresh = responses.map((r, k) => ({ ...r, tickers: [tk("a", k >= 12 && k % 2 === 0)] }));
  assert.equal(exchangeWideShare(windowsFromResponses("foo", fresh, Date.parse(at(0)), Date.parse(at(60)), 5)).degraded, 1);
});

test("guardrails name the human flag that overrides each, and resolved incidents are not counted", async () => {
  const { requiredApprovals, unresolvedIn } = await import("../src/settle/plan.ts");
  const m = { payout: { min_coverage: 0.9 } } as any;
  const inc = { venue: "mxc:KMNO/USDT", start: "2026-12-11T00:00:00.000Z", end: "2026-12-11T01:00:00.000Z" };
  const r = { score: { payout: { basis: "insufficient_evidence" } }, inventory: { slots: 10, covered: 5, alerts: [] }, incidents: [inc, { ...inc, venue: "poloniex:KMNO/USDT" }], verdicts: [{ ...inc, classification: "mm_breach", applied: false }] } as any;
  assert.equal(unresolvedIn(r), 1);
  const flags = requiredApprovals(m, r, unresolvedIn(r), 0.2).map((x) => x.flag);
  assert.deepEqual(flags, ["--accept-unresolved", "--accept-thin-evidence", "--accept-inventory", "--approve-reclass"]);
  assert.deepEqual(requiredApprovals(m, { ...r, score: { payout: { basis: "measured" } }, inventory: null }, 0, 0), []);
});
