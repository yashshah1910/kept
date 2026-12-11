import { test } from "node:test";
import assert from "node:assert/strict";
import {
  classify, computePayout, findOutages, isWashLike, marketContextFrom, payoutFraction, scorePeriod, scoreVenue, slotGrid, incidentsFrom, fromMicro, onePerSlot,
} from "../src/sla/score.ts";
import type { Mandate, Sample, SlotResult } from "../src/sla/types.ts";
import { matchPools, normalizeTickers } from "../src/collector/normalize.ts";

const T0 = Date.parse("2026-12-10T00:00:00Z");
const MIN = 60_000;

const mandate = (over: Partial<Mandate> = {}): Mandate => ({
  id: "t", name: "test", illustrative: true, coin_id: "kamino", symbol: "KMNO", mint: "x",
  sample_interval_min: 5,
  venues: [{ venue: "binance:KMNO/USDT", max_spread_bps: 50, min_depth_2pct_usd: 25_000 }],
  uptime_target: 0.95, max_outage_min: 60, freshness_max_min: 30, incident_min_minutes: 30,
  excuses: { market_move_pct_1h: 5, stale_is_excused: false },
  payout: { retainer_usdc: 10_000, full_at: 0.95, zero_at: 0.8, outage_penalty: 0.05, min_coverage: 0.9, default_fraction: 0.5 },
  ...over,
});
const ob = mandate().venues[0];

const sample = (minute: number, over: Partial<Sample> = {}): Sample => {
  const at = new Date(T0 + minute * MIN + 20_000).toISOString();
  return { venue: ob.venue, sampled_at: at, spread_pct: 0.1, depth_up_usd: 50_000, depth_down_usd: 50_000, volume_usd: 1e6, is_stale: false, last_fetch_at: at, ...over };
};

test("payout curve: 0 below floor, full above target, linear between", () => {
  assert.equal(payoutFraction(0.99, 0.95, 0.8), 1);
  assert.equal(payoutFraction(0.95, 0.95, 0.8), 1);
  assert.equal(payoutFraction(0.8, 0.95, 0.8), 0);
  assert.equal(payoutFraction(0.5, 0.95, 0.8), 0);
  assert.ok(Math.abs(payoutFraction(0.875, 0.95, 0.8) - 0.5) < 1e-12);
  assert.throws(() => payoutFraction(0.9, 0.8, 0.9));
});

test("classify: compliant sample is ok", () => {
  assert.deepEqual(classify(sample(0), ob, mandate(), T0), { status: "ok", reasons: [] });
});

test("classify: spread and each depth side breach separately", () => {
  const r = classify(sample(0, { spread_pct: 1.94, depth_up_usd: 1, depth_down_usd: 3 }), ob, mandate(), T0);
  assert.equal(r.status, "breach");
  assert.equal(r.reasons.length, 3);
  assert.match(r.reasons[0], /spread 1\.94% > 0\.50%/);
  assert.equal(classify(sample(0, { depth_down_usd: 24_999 }), ob, mandate(), T0).status, "breach");
  assert.equal(classify(sample(0, { depth_up_usd: 25_000, depth_down_usd: 25_000, spread_pct: 0.5 }), ob, mandate(), T0).status, "ok", "limits are inclusive");
});

test("classify: stale, old or missing data is never a breach", () => {
  assert.equal(classify(undefined, ob, mandate(), T0).status, "no_data");
  assert.equal(classify(sample(0, { is_stale: true, spread_pct: 9 }), ob, mandate(), T0).status, "no_data");
  assert.equal(classify(sample(0, { is_stale: true }), ob, mandate({ excuses: { stale_is_excused: true } }), T0).status, "excused");
  const old = sample(60, { last_fetch_at: new Date(T0).toISOString(), spread_pct: 9 });
  assert.equal(classify(old, ob, mandate(), T0).status, "no_data");
  assert.equal(classify(sample(0, { depth_up_usd: null }), ob, mandate(), T0).status, "no_data");
});

test("classify: a breach during a market-wide move is excused", () => {
  const ctx = { marketMove1h: () => 6.2 };
  const r = classify(sample(0, { spread_pct: 2 }), ob, mandate(), T0, ctx);
  assert.equal(r.status, "excused");
  assert.match(r.reasons.at(-1)!, /market moved 6\.2%/);
  assert.equal(classify(sample(0, { spread_pct: 2 }), ob, mandate(), T0, { marketMove1h: () => 4.9 }).status, "breach");
  assert.equal(classify(sample(0, { spread_pct: 2 }), ob, mandate(), T0, { marketMove1h: () => null }).status, "breach");
});

test("slot grid covers [start, end) on interval boundaries", () => {
  const g = slotGrid(T0, T0 + 60 * MIN, 5);
  assert.equal(g.length, 12);
  assert.equal(g[0], T0);
  assert.equal(slotGrid(T0 + 2 * MIN, T0 + 10 * MIN, 5).length, 1);
});

test("outages: consecutive breaches join, a no_data gap inside one counts toward its length, ok ends", () => {
  const mk = (st: SlotResult["status"][]): SlotResult[] => st.map((status, i) => ({ slot: new Date(T0 + i * 5 * MIN).toISOString(), status, reasons: [] }));
  const o = findOutages("v", mk(["ok", "breach", "breach", "no_data", "breach", "ok", "breach", "excused", "breach"]), 5);
  assert.equal(o.length, 3);
  assert.deepEqual(o.map((x) => x.minutes), [20, 5, 5], "the gap can't shorten the outage");
  assert.deepEqual(o.map((x) => x.slots), [3, 1, 1]);
  assert.equal(o[0].start, new Date(T0 + 5 * MIN).toISOString());
  assert.equal(o[0].end, new Date(T0 + 25 * MIN).toISOString());
  assert.equal(findOutages("v", mk(["breach", "breach"]), 5)[0].minutes, 10, "open run at period end is closed");
});

test("scoreVenue: uptime excludes no_data and excused; coverage counts them", () => {
  const samples: Sample[] = [];
  for (let i = 0; i < 12; i++) {
    if (i === 3) continue; // collector gap
    samples.push(sample(i * 5, i >= 8 ? { spread_pct: 1.5 } : {}));
  }
  const v = scoreVenue(ob, samples, mandate(), T0, T0 + 60 * MIN);
  assert.deepEqual(v.counts, { ok: 7, breach: 4, excused: 0, no_data: 1 });
  assert.equal(v.uptime, 7 / 11);
  assert.equal(v.coverage, 11 / 12);
  assert.equal(v.longest_outage_min, 20);
});

test("scoreVenue: the latest sample in a slot wins; samples outside the window are ignored", () => {
  const s = [sample(0, { spread_pct: 3 }), sample(2, {}), sample(-5, { spread_pct: 3 }), sample(60, { spread_pct: 3 })];
  const v = scoreVenue(ob, s, mandate(), T0, T0 + 5 * MIN);
  assert.equal(v.slots.length, 1);
  assert.equal(v.slots[0].status, "ok");
});

test("payout: rounds down to the micro-USDC and never exceeds the retainer", () => {
  const m = mandate({ payout: { ...mandate().payout, retainer_usdc: 1000.01 } });
  const p = computePayout(m, 0.9, 1, []);
  // fraction = 0.1/0.15 = 0.666666...; floor(0.666666*1e6)=666666 → 1000.01*0.666666 = 666.672666...
  assert.equal(p.payable_micro, 666_672_666n);
  assert.equal(p.payable_micro + p.withheld_micro, 1_000_010_000n);
  const full = computePayout(m, 1, 1, []);
  assert.equal(full.payable_micro, 1_000_010_000n);
  assert.equal(full.withheld_micro, 0n);
});

test("payout: long outages are penalised, floored at zero", () => {
  const out = { venue: "v", start: "", end: "", minutes: 90, slots: 18 };
  const p = computePayout(mandate(), 0.97, 1, [out, out]);
  assert.equal(fromMicro(p.payable_micro), 9000);
  const z = computePayout(mandate({ payout: { ...mandate().payout, outage_penalty: 0.6 } }), 0.97, 1, [out, out]);
  assert.equal(z.payable_micro, 0n);
});

test("payout: thin evidence pays the lower of the default and the measured pay, and says so", () => {
  const p = computePayout(mandate(), 0.99, 0.5, []);
  assert.equal(p.basis, "insufficient_evidence");
  assert.equal(fromMicro(p.payable_micro), 5000, "measured full pay is capped at the default");
  const low = computePayout(mandate(), 0.857, 0.5, []);
  assert.ok(Math.abs(low.fraction - (0.857 - 0.8) / 0.15) < 1e-9, "missing data never pays more than measured");
  const none = computePayout(mandate(), null, 1, []);
  assert.equal(none.basis, "insufficient_evidence");
  assert.equal(none.fraction, 0.5);
  assert.ok(computePayout(mandate(), 0.99, 0.5, [], 0.5).lines.some((l) => /monitor's, not the market maker's/.test(l)));
});

test("scorePeriod reports how much of the period the collector itself covered", () => {
  const m = mandate();
  const samples = new Map([[ob.venue, Array.from({ length: 6 }, (_, i) => sample(i * 5))]]);
  const up = new Set(Array.from({ length: 6 }, (_, i) => T0 + i * 5 * MIN));
  const r = scorePeriod(m, samples, T0, T0 + 60 * MIN, undefined, undefined, up);
  assert.equal(r.monitor_coverage, 0.5);
  assert.equal(r.coverage, 0.5);
  assert.equal(r.payout.basis, "insufficient_evidence");
});

test("scorePeriod: weighted blend over venues with evidence; incidents need minimum length", () => {
  const m = mandate({
    venues: [
      { venue: "a", max_spread_bps: 50, min_depth_2pct_usd: 1000, weight: 3 },
      { venue: "b", max_spread_bps: 50, min_depth_2pct_usd: 1000, weight: 1 },
      { venue: "c", max_spread_bps: 50, min_depth_2pct_usd: 1000, weight: 1 },
    ],
  });
  const series = (v: string, bad: (i: number) => boolean) =>
    Array.from({ length: 24 }, (_, i) => ({ ...sample(i * 5, bad(i) ? { spread_pct: 2 } : {}), venue: v }));
  const map = new Map<string, Sample[]>([["a", series("a", () => false)], ["b", series("b", (i) => i < 12)]]);
  const s = scorePeriod(m, map, T0, T0 + 120 * MIN);
  assert.equal(s.uptime, (3 * 1 + 1 * 0.5) / 4, "venue c has no evidence and is left out of the blend");
  assert.equal(s.coverage, (3 + 1 + 0) / 5);
  assert.equal(s.payout.basis, "insufficient_evidence");
  assert.equal(incidentsFrom(s, 30).length, 1);
  assert.equal(incidentsFrom(s, 61).length, 0);
});

test("wash flag: big volume on a near-empty book", () => {
  assert.equal(isWashLike(383_700, 1), true);
  assert.equal(isWashLike(383_700, 0), true);
  assert.equal(isWashLike(1_000_000, 132_000), false);
  assert.equal(isWashLike(5_000, 1), false, "tiny volume is not flagged");
  assert.equal(isWashLike(null, 1), false);
});

test("market context: largest 1h move of SOL or BTC", () => {
  const ctx = marketContextFrom({
    solana: [[T0, 100], [T0 + 60 * MIN, 93]],
    bitcoin: [[T0, 100_000], [T0 + 60 * MIN, 101_000]],
  });
  assert.ok(Math.abs(ctx.marketMove1h(T0 + 60 * MIN)! - 7) < 1e-9);
  assert.equal(ctx.marketMove1h(T0 + 30 * MIN), null, "no price an hour before");
});

test("normalize: venue ids for CEX and DEX tickers, duplicate pools get suffixes", () => {
  const base = { last: 1, volume: 1, bid_ask_spread_percentage: 0.1, trust_score: null, timestamp: null, last_traded_at: null, last_fetch_at: null, is_anomaly: false, is_stale: false, trade_url: null };
  const mint = "KMNO3NJSBXFCPJTVHZCXLW7RMTWTT4GVFE7SUUBO9SS";
  const usdc = "EPJFWDD5AUFQSSQEM2QN1XZYBAPC8G4WEGGKZWYTDT1V";
  const rows = normalizeTickers("KMNO", [
    { ...base, base: mint, target: usdc, target_coin_id: "usd-coin", market: { name: "Orca", identifier: "orca" } },
    { ...base, base: "KMNO", target: "USDT", market: { name: "Binance", identifier: "binance" } },
    { ...base, base: mint, target: usdc, target_coin_id: "usd-coin", market: { name: "Orca", identifier: "orca" } },
  ]);
  assert.deepEqual(rows.map((r) => r.venue), ["orca:KMNO/USDC", "binance:KMNO/USDT", "orca:KMNO/USDC#2"]);
  assert.deepEqual(rows.map((r) => r.is_dex), [1, 0, 1]);
  assert.deepEqual(rows.map((r) => r.rank), [1, 2, 3]);
});

test("wash flag is for order books only: a DEX pool with the same ratio is not flagged", () => {
  const mk = (is_dex: boolean) => Array.from({ length: 6 }, (_, i) => sample(i * 5, { volume_usd: 500_000, depth_up_usd: 100, depth_down_usd: 100, is_dex }));
  assert.equal(scoreVenue(ob, mk(false), mandate(), T0, T0 + 30 * MIN).wash_flag, true);
  assert.equal(scoreVenue(ob, mk(true), mandate(), T0, T0 + 30 * MIN).wash_flag, false);
});

test("DEX tickers pin to pools by 24h volume, each pool once, quote symbol must match", () => {
  const t = (venue: string, volume_usd: number, pair = "KMNO/USDC", exchange = "orca") => ({ venue, exchange, pair, is_dex: 1, volume_usd });
  const pools = [
    { pool: "big", dex: "orca", name: "KMNO / USDC", volume_h24_usd: 1_413_958 },
    { pool: "tiny", dex: "orca", name: "KMNO / USDC", volume_h24_usd: 2 },
    { pool: "sol", dex: "orca", name: "KMNO / SOL", volume_h24_usd: 1_400_000 },
    { pool: "ray", dex: "raydium-clmm", name: "KMNO / USDC", volume_h24_usd: 50_000 },
  ];
  const m = matchPools([t("orca:KMNO/USDC", 1_387_355), t("orca:KMNO/USDC#2", 2), t("orca:KMNO/USDT", 9), t("raydium:KMNO/USDC", 52_000, "KMNO/USDC", "raydium")], pools);
  assert.equal(m.get("orca:KMNO/USDC"), "big");
  assert.equal(m.get("orca:KMNO/USDC#2"), "tiny");
  assert.equal(m.has("orca:KMNO/USDT"), false, "no pool with that quote");
  assert.equal(m.get("raydium:KMNO/USDC"), "ray", "raydium matches raydium-clmm");
});

test("a venue that goes dark cannot raise the pay: absent while sampled is a breach, stale fails the per-venue floor", () => {
  const m = mandate({ venues: [{ venue: "a", max_spread_bps: 50, min_depth_2pct_usd: 1000, weight: 13 }, { venue: "b", max_spread_bps: 50, min_depth_2pct_usd: 1000, weight: 1 }] });
  const good = Array.from({ length: 12 }, (_, i) => ({ ...sample(i * 5), venue: "a" }));
  const up = new Set(Array.from({ length: 12 }, (_, i) => T0 + i * 5 * MIN));
  // b missing from the tickers while Kept sampled: every slot is a breach.
  const absent = scorePeriod(m, new Map([["a", good]]), T0, T0 + 60 * MIN, undefined, undefined, up);
  assert.equal(absent.venues[1].counts.breach, 12);
  assert.equal(absent.uptime, 13 / 14);
  // b present but stale every slot: no data, so b alone fails the coverage floor and pay is capped and gated.
  const stale = Array.from({ length: 12 }, (_, i) => ({ ...sample(i * 5, { is_stale: true }), venue: "b" }));
  const s = scorePeriod(m, new Map([["a", good], ["b", stale]]), T0, T0 + 60 * MIN, undefined, undefined, up);
  assert.equal(s.uptime, 1, "b drops out of the blend");
  assert.ok(s.coverage > 0.9, "blended coverage alone would pass");
  assert.equal(s.payout.basis, "insufficient_evidence");
  assert.equal(s.payout.fraction, 0.5, "capped at the default, not the measured full pay");
  assert.ok(s.payout.lines.some((l) => /b has evidence for only/.test(l)));
});

test("going stale never pays more than being measured thin, and an excused slot stays excused when the venue is absent", () => {
  const m = mandate({ venues: [{ venue: "a", max_spread_bps: 50, min_depth_2pct_usd: 1000, weight: 12 }, { venue: "b", max_spread_bps: 50, min_depth_2pct_usd: 1000, weight: 1 }, { venue: "c", max_spread_bps: 50, min_depth_2pct_usd: 1000, weight: 1 }] });
  const up = new Set(Array.from({ length: 12 }, (_, i) => T0 + i * 5 * MIN));
  const series = (v: string, over: Partial<Sample>) => Array.from({ length: 12 }, (_, i) => ({ ...sample(i * 5, over), venue: v }));
  const a = series("a", {});
  const thin = scorePeriod(m, new Map([["a", a], ["b", series("b", { spread_pct: 3 })], ["c", series("c", { spread_pct: 3 })]]), T0, T0 + 60 * MIN, undefined, undefined, up);
  const dark = scorePeriod(m, new Map([["a", a], ["b", series("b", { is_stale: true })], ["c", series("c", { is_stale: true })]]), T0, T0 + 60 * MIN, undefined, undefined, up);
  assert.equal(dark.payout.basis, "insufficient_evidence");
  assert.ok(dark.payout.payable_micro <= thin.payout.payable_micro, `dark ${dark.payout.payable_micro} must not exceed thin ${thin.payout.payable_micro}`);

  const one = mandate({ venues: [{ venue: "x", max_spread_bps: 50, min_depth_2pct_usd: 1000 }] });
  const excused = new Map([["x", new Set([...up].map((t) => new Date(t).toISOString()))]]);
  const r = scorePeriod(one, new Map(), T0, T0 + 60 * MIN, undefined, excused, up);
  assert.equal(r.venues[0].counts.excused, 12);
  assert.equal(r.venues[0].counts.breach, 0);
});

test("a pinned pool that could not be identified in a run is no data, not an absent venue", () => {
  const m = mandate({ venues: [{ venue: "orca:X/USDC", pool: "P", max_spread_bps: 50, min_depth_2pct_usd: 1000 }] });
  const up = new Set(Array.from({ length: 12 }, (_, i) => T0 + i * 5 * MIN));
  const s = Array.from({ length: 12 }, (_, i) => ({ ...sample(i * 5), venue: "orca:X/USDC", unidentified: i >= 6 }));
  const r = scorePeriod(m, new Map([["orca:X/USDC", s]]), T0, T0 + 60 * MIN, undefined, undefined, up);
  assert.equal(r.venues[0].counts.ok, 6);
  assert.equal(r.venues[0].counts.no_data, 6);
  assert.equal(r.venues[0].counts.breach, 0);
});

test("mandates change only from a date on: each period loads the terms in force for it", async () => {
  const { loadMandate, mandateVersions } = await import("../src/sla/mandate.ts");
  const has = (at: string) => loadMandate("kmno-illustrative", Date.parse(at)).venues.some((v) => v.venue === "poloniex:KMNO/USDT");
  assert.ok(mandateVersions("kmno-illustrative").length >= 1);
  assert.equal(has("2026-12-10T00:00:00Z"), true, "10 Dec: the original terms");
  assert.equal(has("2026-12-11T23:55:00Z"), true, "11 Dec: still the original terms");
  assert.equal(has("2026-12-12T00:00:00Z"), false, "from 12 Dec: Poloniex dropped");
  assert.equal(loadMandate("kmno-illustrative").venues.some((v) => v.venue === "poloniex:KMNO/USDT"), false, "no date: the latest");
});

test("a slot sampled twice (overlapping runs) counts once, keeping the latest sample", () => {
  const s = (t: string, v: number) => ({ sampled_at: t, v });
  const got = onePerSlot([s("2026-12-11T00:00:10Z", 1), s("2026-12-11T00:03:00Z", 2), s("2026-12-11T00:05:01Z", 3)], 5);
  assert.deepEqual(got.map((x) => x.v), [2, 3]);
});
