/**
 * The SLA rule engine. Pure functions only: samples and a mandate in, slot
 * statuses, outages, uptime and payout out. No LLM ever touches these numbers.
 */
import type { Mandate, Outage, Payout, PeriodScore, Sample, SlotResult, SlotStatus, VenueObligation, VenueScore } from "./types.ts";

const MIN = 60_000;

export function slotStart(t: number, intervalMin: number): number {
  return Math.floor(t / (intervalMin * MIN)) * intervalMin * MIN;
}

/** All slot starts in [start, end). */
export function slotGrid(start: number, end: number, intervalMin: number): number[] {
  const step = intervalMin * MIN;
  const out: number[] = [];
  for (let s = Math.ceil(start / step) * step; s < end; s += step) out.push(s);
  return out;
}

export interface MarketContext {
  /** Absolute % move of SOL or BTC over the hour ending at time t, whichever is larger. Null if unknown. */
  marketMove1h(t: number): number | null;
}

/** Classify a single sample against a venue's obligations. */
export function classify(
  s: Sample | undefined,
  ob: VenueObligation,
  m: Pick<Mandate, "freshness_max_min" | "excuses">,
  slotT: number,
  ctx?: MarketContext,
): { status: SlotStatus; reasons: string[] } {
  if (!s) return { status: "no_data", reasons: ["no sample"] };
  if (s.unidentified) return { status: "no_data", reasons: ["pool not identified in this run (no listed pool matched the pinned one by 24h volume)"] };
  const sampledAt = Date.parse(s.sampled_at);
  if (s.last_fetch_at) {
    const ageMin = (sampledAt - Date.parse(s.last_fetch_at)) / MIN;
    if (ageMin > m.freshness_max_min) return { status: "no_data", reasons: [`data ${Math.round(ageMin)} min old`] };
  }
  if (s.is_stale) {
    return m.excuses.stale_is_excused
      ? { status: "excused", reasons: ["venue marked stale by CoinGecko"] }
      : { status: "no_data", reasons: ["venue marked stale by CoinGecko"] };
  }
  if (s.spread_pct === null || s.depth_up_usd === null || s.depth_down_usd === null) {
    return { status: "no_data", reasons: ["spread or depth not reported"] };
  }
  const reasons: string[] = [];
  const maxSpreadPct = ob.max_spread_bps / 100;
  if (s.spread_pct > maxSpreadPct) reasons.push(`spread ${fmtPct(s.spread_pct)} > ${fmtPct(maxSpreadPct)}`);
  if (s.depth_up_usd < ob.min_depth_2pct_usd) reasons.push(`depth +2% ${fmtUsd(s.depth_up_usd)} < ${fmtUsd(ob.min_depth_2pct_usd)}`);
  if (s.depth_down_usd < ob.min_depth_2pct_usd) reasons.push(`depth -2% ${fmtUsd(s.depth_down_usd)} < ${fmtUsd(ob.min_depth_2pct_usd)}`);
  if (!reasons.length) return { status: "ok", reasons: [] };
  const lim = m.excuses.market_move_pct_1h;
  const move = ctx?.marketMove1h(slotT);
  if (lim !== undefined && move !== null && move !== undefined && move >= lim) {
    return { status: "excused", reasons: [...reasons, `excused: market moved ${move.toFixed(1)}% in 1h (limit ${lim}%)`] };
  }
  return { status: "breach", reasons };
}

/**
 * Maximal runs of breach slots. ok/excused end a run; no_data slots inside one do not break it, and the
 * outage lasts from its first breach to the end of its last, so a gap in the data (a collector restart,
 * or a run deleted from the evidence) cannot shorten an outage under the mandate's limit.
 */
export function findOutages(venue: string, slots: SlotResult[], intervalMin: number): Outage[] {
  const out: Outage[] = [];
  let cur: { start: number; last: number; n: number } | null = null;
  const close = () => {
    if (cur) out.push({ venue, start: iso(cur.start), end: iso(cur.last + intervalMin * MIN), minutes: (cur.last + intervalMin * MIN - cur.start) / MIN, slots: cur.n });
    cur = null;
  };
  for (const s of slots) {
    const t = Date.parse(s.slot);
    if (s.status === "breach") {
      if (cur) { cur.last = t; cur.n++; } else cur = { start: t, last: t, n: 1 };
    } else if (s.status !== "no_data") close();
  }
  close();
  return out;
}

export function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const a = [...xs].sort((x, y) => x - y);
  const mid = a.length >> 1;
  return a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2;
}

/**
 * `excusedSlots` holds slot starts (ISO) that an accepted investigation found excused:
 * a breach in one of those slots counts as excused instead.
 */
/** The latest sample in each slot (a slot sampled twice, e.g. by an overlapping run, counts once), keyed by slot start. */
export function latestBySlot<S extends { sampled_at: string }>(samples: S[], intervalMin: number): Map<number, S> {
  const bySlot = new Map<number, S>();
  for (const s of samples) {
    const t = Date.parse(s.sampled_at);
    const k = slotStart(t, intervalMin);
    const prev = bySlot.get(k);
    if (!prev || Date.parse(prev.sampled_at) <= t) bySlot.set(k, s);
  }
  return bySlot;
}

/** One sample per slot, the latest, in time order. */
export const onePerSlot = <S extends { sampled_at: string }>(samples: S[], intervalMin: number): S[] =>
  [...latestBySlot(samples, intervalMin).entries()].sort((a, b) => a[0] - b[0]).map(([, s]) => s);

export function scoreVenue(ob: VenueObligation, samples: Sample[], m: Mandate, start: number, end: number, ctx?: MarketContext, excusedSlots?: Set<string>, monitorUp?: Set<number>): VenueScore {
  const bySlot = latestBySlot(samples.filter((s) => { const t = Date.parse(s.sampled_at); return t >= start && t < end; }), m.sample_interval_min);
  const slots: SlotResult[] = slotGrid(start, end, m.sample_interval_min).map((t) => {
    const sample = bySlot.get(t);
    // Kept sampled the token in this slot and the venue was not in CoinGecko's tickers at all: the venue was
    // not quoting, which is the market maker's obligation. (Stale or old data stays "no data".) A corroborated
    // verdict can still excuse it, e.g. when the whole exchange dropped out.
    if (!sample && monitorUp?.has(t)) {
      const reasons = ["venue absent from CoinGecko tickers while Kept was sampling"];
      if (excusedSlots?.has(iso(t))) return { slot: iso(t), status: "excused" as const, reasons: [...reasons, "excused by investigation"], sample };
      return { slot: iso(t), status: "breach" as const, reasons, sample };
    }
    const c = classify(sample, ob, m, t, ctx);
    if (c.status === "breach" && excusedSlots?.has(iso(t))) return { slot: iso(t), status: "excused" as const, reasons: [...c.reasons, "excused by investigation"], sample };
    return { slot: iso(t), status: c.status, reasons: c.reasons, sample };
  });
  const counts: Record<SlotStatus, number> = { ok: 0, breach: 0, excused: 0, no_data: 0 };
  for (const s of slots) counts[s.status]++;
  // No-data slots while Kept was sampling (stale or unreported venue data): neutral for uptime, but counted
  // against the venue when evidence is thin, so going dark can never pay more than being measured.
  const dark = monitorUp ? slots.filter((x) => x.status === "no_data" && monitorUp.has(Date.parse(x.slot))).length : 0;
  const scored = counts.ok + counts.breach;
  const outages = findOutages(ob.venue, slots, m.sample_interval_min);
  const live = slots.filter((s) => s.sample && s.status !== "no_data").map((s) => s.sample!);
  const medVol = median(live.map((s) => s.volume_usd ?? 0));
  const medDepth = median(live.map((s) => Math.min(s.depth_up_usd ?? 0, s.depth_down_usd ?? 0)));
  return {
    venue: ob.venue,
    weight: ob.weight ?? 1,
    slots,
    counts,
    uptime: scored ? counts.ok / scored : null,
    dark_slots: dark,
    coverage: slots.length ? (counts.ok + counts.breach + counts.excused) / slots.length : 0,
    outages,
    longest_outage_min: Math.max(0, ...outages.map((o) => o.minutes)),
    median_spread_pct: median(live.map((s) => s.spread_pct ?? 0)),
    median_min_depth_usd: medDepth,
    // Pools trade far more than their modelled ±2% depth by design, so the ratio only means something for order books.
    wash_flag: !live.some((s) => s.is_dex) && isWashLike(medVol, medDepth, m.wash_ratio),
  };
}

/** 24h volume more than `ratio` times the thinner ±2% side suggests volume the book could not have carried. */
export function isWashLike(volume: number | null, minDepth: number | null, ratio = 100): boolean {
  if (volume === null || minDepth === null || volume < 10_000) return false;
  return minDepth <= 0 ? true : volume / minDepth > ratio;
}

/** Linear payout curve: 0 at or below zero_at, 1 at or above full_at. */
export function payoutFraction(uptime: number, fullAt: number, zeroAt: number): number {
  if (!(fullAt > zeroAt)) throw new Error("payout.full_at must be greater than payout.zero_at");
  if (uptime >= fullAt) return 1;
  if (uptime <= zeroAt) return 0;
  return (uptime - zeroAt) / (fullAt - zeroAt);
}

export const toMicro = (usdc: number) => BigInt(Math.round(usdc * 1_000_000));
export const fromMicro = (m: bigint) => Number(m) / 1_000_000;

function worstVenue(venues: VenueScore[]): { venue: string; coverage: number } | undefined {
  return venues.reduce<{ venue: string; coverage: number } | undefined>((w, v) => (!w || v.coverage < w.coverage ? { venue: v.venue, coverage: v.coverage } : w), undefined);
}

/**
 * `worst` is the venue with the least evidence. Every venue must meet the coverage minimum on its own:
 * otherwise a venue that goes dark (stale, unscorable) would drop out of the blend and raise the pay.
 */
export function computePayout(m: Mandate, uptime: number | null, coverage: number, longOutages: Outage[], monitorCoverage?: number, worst?: { venue: string; coverage: number }, strictUptime?: number | null): Payout {
  const p = m.payout;
  const retainer = toMicro(p.retainer_usdc);
  const lines: string[] = [];
  let fraction: number;
  let basis: Payout["basis"] = "uptime";
  // Measured pay: the uptime curve minus outage penalties.
  let measured: number | null = null;
  const measuredLines: string[] = [];
  if (uptime !== null) {
    measured = payoutFraction(uptime, p.full_at, p.zero_at);
    measuredLines.push(`Blended uptime ${fmtPct(uptime * 100)} on a curve of 0% pay at ${fmtPct(p.zero_at * 100)} to full pay at ${fmtPct(p.full_at * 100)} gives ${fmtPct(measured * 100)}.`);
    const pen = (p.outage_penalty ?? 0) * longOutages.length;
    if (pen > 0) {
      measuredLines.push(`${longOutages.length} outage(s) longer than ${m.max_outage_min} min cost ${fmtPct(pen * 100)}.`);
      measured = Math.max(0, measured - pen);
    }
  }
  const venueShort = worst !== undefined && worst.coverage < p.min_coverage;
  if (uptime === null || coverage < p.min_coverage || venueShort) {
    basis = "insufficient_evidence";
    if (coverage < p.min_coverage || uptime === null) lines.push(`Evidence coverage ${fmtPct(coverage * 100)} is below the ${fmtPct(p.min_coverage * 100)} minimum.`);
    if (venueShort) lines.push(`${worst!.venue} has evidence for only ${fmtPct(worst!.coverage * 100)} of the period, below the ${fmtPct(p.min_coverage * 100)} minimum every venue must meet.`);
    if (monitorCoverage !== undefined && monitorCoverage < p.min_coverage)
      lines.push(`Kept's own collector ran in only ${fmtPct(monitorCoverage * 100)} of the period's slots; that gap is the monitor's, not the market maker's.`);
    lines.push(...measuredLines);
    // Missing evidence never pays more than what was measured, counting a venue's dark slots (no usable data
    // while Kept was sampling) as breaches.
    let cap = measured;
    if (strictUptime !== undefined && strictUptime !== null) {
      const strict = Math.max(0, payoutFraction(strictUptime, p.full_at, p.zero_at) - (p.outage_penalty ?? 0) * longOutages.length);
      if (cap === null || strict < cap) {
        lines.push(`Counting slots with no usable venue data as breaches, uptime is ${fmtPct(strictUptime * 100)}, worth ${fmtPct(strict * 100)}.`);
        cap = strict;
      }
    }
    fraction = cap === null ? p.default_fraction : Math.min(p.default_fraction, cap);
    lines.push(
      cap === null
        ? `Nothing was measurable, so the contract default of ${fmtPct(p.default_fraction * 100)} applies.`
        : `Pay is the lower of the contract default (${fmtPct(p.default_fraction * 100)}) and the measured ${fmtPct(cap * 100)}: ${fmtPct(fraction * 100)}. A human must accept thin evidence before it is paid.`,
    );
  } else {
    fraction = measured!;
    lines.push(...measuredLines);
  }
  fraction = Math.min(1, Math.max(0, fraction));
  // Round DOWN to the micro-USDC; never pay more than the retainer.
  const payable = (retainer * BigInt(Math.floor(fraction * 1_000_000))) / 1_000_000n;
  return { retainer_usdc: p.retainer_usdc, fraction, payable_micro: payable, withheld_micro: retainer - payable, basis, lines };
}

/**
 * `monitorUp` holds the slot starts in which Kept's collector stored data for this token. Slots outside it
 * are the monitor's downtime; they are reported separately so a gap is never blamed on the market maker.
 */
export function scorePeriod(m: Mandate, samplesByVenue: Map<string, Sample[]>, start: number, end: number, ctx?: MarketContext, excused?: Map<string, Set<string>>, monitorUp?: Set<number>): PeriodScore {
  const venues = m.venues.map((ob) => scoreVenue(ob, samplesByVenue.get(ob.venue) ?? [], m, start, end, ctx, excused?.get(ob.venue), monitorUp));
  let wSum = 0, uSum = 0;
  for (const v of venues) if (v.uptime !== null) { wSum += v.weight; uSum += v.weight * v.uptime; }
  const uptime = wSum ? uSum / wSum : null;
  // Strict uptime: dark slots count as breaches. Used only to cap pay when evidence is insufficient.
  let sw = 0, su = 0;
  for (const v of venues) {
    const den = v.counts.ok + v.counts.breach + (v.dark_slots ?? 0);
    if (den) { sw += v.weight; su += (v.weight * v.counts.ok) / den; }
  }
  const strictUptime = sw ? su / sw : null;
  const totalW = venues.reduce((a, v) => a + v.weight, 0);
  const coverage = totalW ? venues.reduce((a, v) => a + v.weight * v.coverage, 0) / totalW : 0;
  const outages_over_limit = venues.flatMap((v) => v.outages.filter((o) => o.minutes > m.max_outage_min));
  const grid = slotGrid(start, end, m.sample_interval_min);
  const monitor_coverage = monitorUp ? (grid.length ? grid.filter((t) => monitorUp.has(t)).length / grid.length : 0) : undefined;
  return {
    mandate_id: m.id, start: iso(start), end: iso(end), venues, uptime, coverage, outages_over_limit,
    ...(monitor_coverage !== undefined ? { monitor_coverage } : {}),
    payout: computePayout(m, uptime, coverage, outages_over_limit, monitor_coverage, worstVenue(venues), strictUptime),
  };
}

/** Breach runs long enough to hand to the investigator. */
export function incidentsFrom(score: PeriodScore, minMinutes: number): Outage[] {
  return score.venues.flatMap((v) => v.outages.filter((o) => o.minutes >= minMinutes));
}

/** Build a MarketContext from (time, price) series for SOL and BTC. */
export function marketContextFrom(series: Record<string, Array<[number, number]>>): MarketContext {
  const sorted = Object.values(series).map((s) => [...s].sort((a, b) => a[0] - b[0]));
  const at = (s: Array<[number, number]>, t: number) => {
    let best: [number, number] | undefined;
    for (const p of s) { if (p[0] <= t) best = p; else break; }
    return best && t - best[0] <= 15 * MIN ? best[1] : null;
  };
  return {
    marketMove1h(t) {
      let worst: number | null = null;
      for (const s of sorted) {
        const a = at(s, t - 60 * MIN), b = at(s, t);
        if (a === null || b === null) continue;
        const mv = Math.abs((b - a) / a) * 100;
        worst = worst === null ? mv : Math.max(worst, mv);
      }
      return worst;
    },
  };
}

export const iso = (t: number) => new Date(t).toISOString();
export const fmtPct = (x: number) => `${x.toFixed(x < 1 ? 2 : x < 10 ? 2 : 1)}%`;
export const fmtUsd = (x: number) => `$${Math.round(x).toLocaleString("en-US")}`;

/** Slot starts covered by an outage, for turning an "excused" verdict into slot overrides. */
export function outageSlots(o: Outage, intervalMin: number): string[] {
  const out: string[] = [];
  for (let t = Date.parse(o.start); t < Date.parse(o.end); t += intervalMin * MIN) out.push(iso(t));
  return out;
}
