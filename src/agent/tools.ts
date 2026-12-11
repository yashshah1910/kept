/**
 * The investigator's toolset. Thin wrappers over the local evidence store and
 * live CoinGecko calls. Every figure goes through the FactRegistry so Claude can
 * cite it but never invent it.
 */
import { venueFilter } from "../sla/load.ts";
import { betaZodTool } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";
import * as cg from "../cg.ts";
import { db, saveRaw } from "../store.ts";
import { loadTokens } from "../config.ts";
import { classify, median, onePerSlot } from "../sla/score.ts";
import { BASELINE_HOURS, MIN_OTHER_TOKENS, WIDENING_FACTOR, corroborator, exchangeOf } from "../settle/corroborate.ts";
import type { Mandate, Outage, Sample } from "../sla/types.ts";
import { fmt, type FactRegistry, type FactSource } from "./facts.ts";

const MIN = 60_000;

export interface Finding {
  classification: "excused" | "mm_breach" | "needs_human";
  confidence: "high" | "medium" | "low";
  headline: string;
  notice_markdown: string;
  cause: string;
}

export interface TraceStep {
  tool: string;
  input: unknown;
  output: string;
  at: string;
}

export interface ToolContext {
  mandate: Mandate;
  incident: Outage;
  facts: FactRegistry;
  trace: TraceStep[];
  /** Called by submit_finding after the notice passes verification. */
  onFinding: (f: Finding) => string | null;
}

const fetchSource = (() => {
  const cache = new Map<number, FactSource>();
  return (fetchId: number): FactSource => {
    let s = cache.get(fetchId);
    if (!s) {
      const r = db().prepare(`SELECT id, url, fetched_at, sha256, raw_path FROM fetches WHERE id = ?`).get(fetchId) as any;
      s = r ? { kind: "coingecko", url: r.url, fetched_at: r.fetched_at, sha256: r.sha256, raw_path: r.raw_path, fetch_id: r.id } : { kind: "kept_store", fetch_id: fetchId };
      cache.set(fetchId, s);
    }
    return s;
  };
})();

const computed = (note: string): FactSource => ({ kind: "computed", note });
/** A figure computed from stored samples, citing every response those samples came from. */
const computedFrom = (note: string, rows: Array<{ fetch_id?: number | null }>): FactSource => ({
  kind: "computed",
  note,
  fetch_ids: [...new Set(rows.map((r) => r.fetch_id).filter((x): x is number => typeof x === "number"))].sort((a, b) => a - b),
});

/** submit_finding's input. Exported so the investigator can accept a valid finding without another request. */
export const FindingZ = z.object({
  classification: z.enum(["excused", "mm_breach", "needs_human"]),
  confidence: z.enum(["high", "medium", "low"]),
  cause: z.string().describe("One short phrase naming the most likely cause, no digits"),
  headline: z.string().describe("One sentence for the incident card, no digits except via {{fN}}"),
  notice_markdown: z.string().describe("The breach notice for the token team's finance lead"),
});

function window(ctx: ToolContext, before: number, after: number) {
  return { from: Date.parse(ctx.incident.start) - before * MIN, to: Date.parse(ctx.incident.end) + after * MIN };
}

function traced<T>(ctx: ToolContext, name: string, fn: (input: T) => Promise<unknown> | unknown) {
  return async (input: T) => {
    let out: string;
    try {
      out = JSON.stringify(await fn(input));
    } catch (e) {
      out = JSON.stringify({ error: (e as Error).message.slice(0, 400) });
    }
    ctx.trace.push({ tool: name, input, output: out, at: new Date().toISOString() });
    return out;
  };
}

function rowsToSamples(rows: any[]): Sample[] {
  return rows.map((r) => ({ ...r, is_stale: !!r.is_stale }));
}

/** Evenly thin a series to at most n points, always keeping first and last. */
function thin<T>(xs: T[], n: number): T[] {
  if (xs.length <= n) return xs;
  const out: T[] = [];
  for (let i = 0; i < n; i++) out.push(xs[Math.round((i * (xs.length - 1)) / (n - 1))]);
  return out;
}

export function buildTools(ctx: ToolContext) {
  const { mandate: m, facts: F } = ctx;
  const ob = (venue: string) => m.venues.find((v) => v.venue === venue);

  const venueHistory = betaZodTool({
    name: "venue_history",
    description:
      "Spread and ±2% depth samples (CoinGecko /coins/{id}/tickers?depth=true, stored every 5 minutes) for one venue of this token, around the incident. Use it to see when the shortfall began and ended and how far below the thresholds it was.",
    inputSchema: z.object({
      venue: z.string().describe('Venue id, e.g. "poloniex:KMNO/USDT"'),
      minutes_before: z.number().int().min(0).max(1440).describe("How far before the incident start to include"),
      minutes_after: z.number().int().min(0).max(1440).describe("How far after the incident end to include"),
    }),
    run: traced(ctx, "venue_history", ({ venue, minutes_before, minutes_after }: { venue: string; minutes_before: number; minutes_after: number }) => {
      const w = window(ctx, minutes_before, minutes_after);
      // Same pool-aware selection as the scorer, so Claude reads the pool that was scored.
      const vf = venueFilter(m, venue);
      // One sample per slot, the latest, as the scorer counts them.
      const rows = onePerSlot(rowsToSamples(
        db().prepare(`SELECT venue, sampled_at, spread_pct, depth_up_usd, depth_down_usd, volume_usd, is_stale, last_fetch_at, fetch_id FROM tickers
          WHERE coin_id = ? AND ${vf.sql} AND sampled_at >= ? AND sampled_at < ? ORDER BY sampled_at`)
          .all(m.coin_id, vf.arg, new Date(w.from).toISOString(), new Date(w.to).toISOString()) as any[],
      ), m.sample_interval_min);
      if (!rows.length) return { venue, samples: 0, note: "No stored samples for this venue in the window." };
      const o = ob(venue);
      const isBreach = (s: Sample) => !!o && classify(s, o, m, Date.parse(s.sampled_at)).status === "breach";
      // Figures for the incident itself; the samples before and after are context only, and say so.
      const iS = Date.parse(ctx.incident.start), iE = Date.parse(ctx.incident.end);
      const inInc = (s: Sample) => { const t = Date.parse(s.sampled_at); return t >= iS && t < iE; };
      const inside = rows.filter(inInc);
      const live = inside.filter((r) => r.spread_pct !== null);
      const thinner = (s: Sample) => Math.min(s.depth_up_usd ?? 0, s.depth_down_usd ?? 0);
      const src = (s: Sample) => fetchSource(s.fetch_id!);
      const mSpread = median(live.map((s) => s.spread_pct!));
      const mDepth = median(live.map(thinner));
      const maxSpread = live.reduce<Sample | null>((a, s) => (!a || s.spread_pct! > a.spread_pct! ? s : a), null);
      // Where the same shortfall began, if it began before this incident's window (e.g. in the previous period).
      // Looked up on its own, up to 48 hours back, whatever window was asked for.
      const back = onePerSlot(rowsToSamples(
        db().prepare(`SELECT venue, sampled_at, spread_pct, depth_up_usd, depth_down_usd, volume_usd, is_stale, last_fetch_at, fetch_id FROM tickers
          WHERE coin_id = ? AND ${vf.sql} AND sampled_at >= ? AND sampled_at < ? ORDER BY sampled_at`)
          .all(m.coin_id, vf.arg, new Date(iS - 48 * 3600_000).toISOString(), new Date(iS).toISOString()) as any[],
      ), m.sample_interval_min);
      let since: Sample | null = null;
      let i = back.length - 1;
      for (; i >= 0 && isBreach(back[i]); i--) since = back[i];
      const sinceFirstData = since !== null && i < 0; // breaching as far back as Kept has data
      return {
        venue,
        incident_window: `${ctx.incident.start} to ${ctx.incident.end}; the figures below are for this window only. Series points outside it are marked in_incident: false and are context.`,
        obligation: o && {
          max_spread: F.ref(`${venue} mandate max spread`, o.max_spread_bps / 100, fmt.pct(o.max_spread_bps / 100), computed(`mandate ${m.id}`)),
          min_depth_each_side: F.ref(`${venue} mandate min ±2% depth`, o.min_depth_2pct_usd, fmt.usd(o.min_depth_2pct_usd), computed(`mandate ${m.id}`)),
        },
        samples_in_incident: F.ref(`${venue} samples in the incident`, inside.length, fmt.int(inside.length), computedFrom(`count of ${m.sample_interval_min}-minute slots in the incident window with a stored sample (the latest one per slot, as the scorer counts)`, inside)),
        breaching_samples_in_incident: o ? F.ref(`${venue} samples below thresholds in the incident`, inside.filter(isBreach).length, fmt.int(inside.filter(isBreach).length), computed("rule engine")) : "venue not in mandate",
        stale_samples_in_incident: inside.filter((r) => r.is_stale).length,
        median_spread_in_incident: mSpread === null ? null : F.ref(`${venue} median spread in the incident`, mSpread, fmt.pct(mSpread), computedFrom("median of the incident's samples", live)),
        max_spread_in_incident: maxSpread ? F.ref(`${venue} widest spread in the incident`, maxSpread.spread_pct!, fmt.pct(maxSpread.spread_pct!), src(maxSpread)) : null,
        median_thinner_side_depth_in_incident: mDepth === null ? null : F.ref(`${venue} median thinner-side ±2% depth in the incident`, mDepth, fmt.usd(mDepth), computedFrom("median of the incident's samples", live)),
        shortfall_began_earlier: since
          ? { at: F.ref(`${venue} start of the same shortfall`, since.sampled_at, fmt.time(since.sampled_at), src(since)), note: `The venue was already below its thresholds before this incident's window (for example in the previous settlement period). This incident is the part inside this period.${sinceFirstData ? " This is Kept's first sample of the venue in the last 48 hours, so the shortfall began at or before it." : ""}` }
          : back.length ? "no: the sample just before the incident met the obligation or had no data" : "unknown: Kept has no samples of this venue from before the incident",
        series: thin(rows, 24).map((s) => ({
          in_incident: inInc(s),
          time: F.ref(`${venue} sample time`, s.sampled_at, fmt.time(s.sampled_at), src(s)),
          spread: s.spread_pct === null ? null : F.ref(`${venue} spread at ${s.sampled_at}`, s.spread_pct, fmt.pct(s.spread_pct), src(s)),
          depth_plus_2pct: s.depth_up_usd === null ? null : F.ref(`${venue} +2% depth at ${s.sampled_at}`, s.depth_up_usd, fmt.usd(s.depth_up_usd), src(s)),
          depth_minus_2pct: s.depth_down_usd === null ? null : F.ref(`${venue} -2% depth at ${s.sampled_at}`, s.depth_down_usd, fmt.usd(s.depth_down_usd), src(s)),
          volume_24h: s.volume_usd === null ? null : F.ref(`${venue} 24h volume at ${s.sampled_at}`, s.volume_usd, fmt.usd(s.volume_usd), src(s)),
          stale: s.is_stale,
        })),
      };
    }),
  });

  const exchangeAcrossTokens = betaZodTool({
    name: "exchange_across_tokens",
    description:
      "How the same exchange looked for every other token Kept samples during the incident window, against each token's own median over the six hours before. If many unrelated tokens are stale, missing or much wider than their usual on this exchange at the same time, the cause is likely the exchange, not the market maker. Also returns whether the code-side corroboration rule (the one that decides whether an 'excused' verdict moves money) holds.",
    inputSchema: z.object({ exchange: z.string().describe('CoinGecko exchange id, e.g. "poloniex", "mxc", "binance", "orca"') }),
    run: traced(ctx, "exchange_across_tokens", ({ exchange }: { exchange: string }) => {
      const w = window(ctx, 0, 0);
      const rows = db().prepare(`SELECT coin_id, venue, sampled_at, spread_pct, depth_up_usd, depth_down_usd, is_stale, fetch_id FROM tickers
        WHERE exchange = ? AND sampled_at >= ? AND sampled_at < ? AND venue NOT LIKE '%#%'`)
        .all(exchange, new Date(w.from).toISOString(), new Date(w.to).toISOString()) as any[];
      // One pair per token, one sample per slot: for the incident token the mandate's pair on this exchange,
      // for the others the pair with the most samples. Overlapping runs and second pairs would otherwise
      // inflate counts and blend in a different book.
      const mandatePair = m.venues.find((o) => !o.pool && exchangeOf(o.venue) === exchange)?.venue;
      const byVenue = new Map<string, any[]>();
      for (const r of rows) (byVenue.get(r.venue) ?? byVenue.set(r.venue, []).get(r.venue)!).push(r);
      const pairs = new Map<string, Array<{ venue: string; rs: any[] }>>();
      for (const [venue, vr] of byVenue) {
        const coin = vr[0].coin_id;
        (pairs.get(coin) ?? pairs.set(coin, []).get(coin)!).push({ venue, rs: onePerSlot(vr, m.sample_interval_min) });
      }
      const by = new Map<string, { venue: string; rs: any[] }>();
      for (const [coin, ps] of pairs) {
        const pick = (coin === m.coin_id && ps.find((p) => p.venue === mandatePair)) || ps.reduce((a, b) => (b.rs.length > a.rs.length ? b : a));
        by.set(coin, pick);
      }
      // Each token's own usual on this exchange: the median live spread over the hours before the window, same pair.
      const prior = db().prepare(`SELECT venue, sampled_at, spread_pct FROM tickers WHERE exchange = ? AND sampled_at >= ? AND sampled_at < ? AND venue NOT LIKE '%#%' AND spread_pct IS NOT NULL AND NOT is_stale`)
        .all(exchange, new Date(w.from - BASELINE_HOURS * 3600_000).toISOString(), new Date(w.from).toISOString()) as any[];
      const usual = new Map<string, any[]>();
      for (const r of prior) (usual.get(r.venue) ?? usual.set(r.venue, []).get(r.venue)!).push(r);
      const tokens = loadTokens();
      const per = [...by.entries()].map(([coin, { venue, rs }]) => {
        const live = rs.filter((r) => r.spread_pct !== null && !r.is_stale);
        const sym = tokens.find((t) => t.coin_id === coin)?.symbol ?? coin;
        const ms = median(live.map((r) => r.spread_pct));
        const md = median(live.map((r) => Math.min(r.depth_up_usd ?? 0, r.depth_down_usd ?? 0)));
        const before = onePerSlot(usual.get(venue) ?? [], m.sample_interval_min);
        const base = median(before.map((r) => r.spread_pct));
        const stale = rs.filter((r) => r.is_stale).length;
        return {
          token: sym,
          pair: venue,
          is_incident_token: coin === m.coin_id,
          usual_spread: base === null ? null : F.ref(`${exchange} ${sym} median spread over the ${BASELINE_HOURS} h before`, base, fmt.pct(base), computed(`median over the ${BASELINE_HOURS} hours before the incident, one sample per slot`)),
          spread_vs_usual: base && ms !== null ? F.ref(`${exchange} ${sym} spread vs its usual`, ms / base, `${(ms / base).toFixed(1)}x`, computed("incident median / prior median")) : null,
          samples: rs.length,
          stale_share: F.ref(`${exchange} ${sym} stale share`, (100 * stale) / rs.length, fmt.pct((100 * stale) / rs.length), computedFrom("percent of slots whose sample is flagged is_stale", rs)),
          median_spread: ms === null ? null : F.ref(`${exchange} ${sym} median spread`, ms, fmt.pct(ms), computedFrom("median over the incident window, one sample per slot", live)),
          median_thinner_side_depth: md === null ? null : F.ref(`${exchange} ${sym} median thinner ±2% depth`, md, fmt.usd(md), computedFrom("median over the incident window, one sample per slot", live)),
        };
      });
      return {
        exchange,
        tokens_listed_here: F.ref(`${exchange} tokens with samples`, per.length, fmt.int(per.length), computed("count")),
        tokens_sampled_by_kept: F.ref("tokens Kept samples", tokens.length, fmt.int(tokens.length), computed("config/tokens.yaml")),
        per_token: per,
        code_check: exchange !== exchangeOf(ctx.incident.venue) ? undefined : (() => {
          const c = corroborator(m)(ctx.incident);
          return { corroborated: c.ok, rule: `An 'excused' verdict moves money only if at least half (and at least ${MIN_OTHER_TOKENS}) of the other tokens on the exchange were missing or stale in at least half the incident's runs and at least ${WIDENING_FACTOR}x as often as in the ${BASELINE_HOURS} hours before, or at least ${WIDENING_FACTOR}x wider than their own prior median.`, basis: c.basis };
        })(),
      };
    }),
  });

  const tokenAcrossVenues = betaZodTool({
    name: "token_across_venues",
    description:
      "Every mandate venue for this token at the incident midpoint: spread, ±2% depth and whether it met its obligation. If every venue degraded together, the cause is token-wide (a liquidity event), not one venue.",
    inputSchema: z.object({}),
    run: traced(ctx, "token_across_venues", () => {
      const mid = (Date.parse(ctx.incident.start) + Date.parse(ctx.incident.end)) / 2;
      const r = db().prepare(`SELECT fetch_id, sampled_at FROM tickers WHERE coin_id = ? AND sampled_at <= ? ORDER BY sampled_at DESC LIMIT 1`).get(m.coin_id, new Date(mid).toISOString()) as any;
      if (!r) return { note: "no sample at the midpoint" };
      // Every tickers page of that run, not only the page holding the latest row.
      const runRows = db().prepare(`SELECT t.venue, t.sampled_at, t.spread_pct, t.depth_up_usd, t.depth_down_usd, t.volume_usd, t.is_stale, t.last_fetch_at, t.fetch_id, t.pool
        FROM tickers t WHERE t.coin_id = ? AND t.fetch_id IN (SELECT id FROM fetches WHERE run_id = (SELECT run_id FROM fetches WHERE id = ?) AND coin_id = ?)`)
        .all(m.coin_id, r.fetch_id, m.coin_id) as any[];
      const rows = rowsToSamples(runRows.map(({ pool: _p, ...x }) => x));
      const src = fetchSource(r.fetch_id);
      const venues = m.venues.map((o) => {
        const i = runRows.findIndex((x) => (o.pool ? x.pool === o.pool : x.venue === o.venue));
        const s = i >= 0 ? rows[i] : undefined;
        const c = classify(s, o, m, mid);
        return {
          venue: o.venue,
          // Not listed while Kept was sampling counts as a breach in the scorer, so it does here too.
          status: s ? c.status : "breach",
          ...(s ? {} : { note: "not listed by CoinGecko in this run; the scorer counts that as a breach while Kept was sampling" }),
          spread: s?.spread_pct == null ? null : F.ref(`${o.venue} spread at midpoint`, s.spread_pct, fmt.pct(s.spread_pct), src),
          thinner_side_depth: s?.depth_up_usd == null || s?.depth_down_usd == null ? null : F.ref(`${o.venue} thinner ±2% depth at midpoint`, Math.min(s.depth_up_usd, s.depth_down_usd), fmt.usd(Math.min(s.depth_up_usd, s.depth_down_usd)), src),
        };
      });
      const failing = venues.filter((v) => v.status === "breach").length;
      return {
        at: F.ref("midpoint sample time", r.sampled_at, fmt.time(r.sampled_at), src),
        venues_failing: F.ref("mandate venues below thresholds at midpoint", failing, fmt.int(failing), computed("rule engine")),
        venues_total: F.ref("mandate venues", venues.length, fmt.int(venues.length), computed(`mandate ${m.id}`)),
        venues,
      };
    }),
  });

  const marketContext = betaZodTool({
    name: "market_context",
    description:
      "SOL, BTC and this token's price moves around the incident, including the largest one-hour move inside it (the one to compare with the mandate's one-hour excuse threshold) (CoinGecko /simple/price samples Kept stores every 5 minutes, plus a live /coins/{id}/market_chart call). The mandate excuses breaches during large market-wide moves.",
    inputSchema: z.object({}),
    run: traced(ctx, "market_context", async () => {
      const start = Date.parse(ctx.incident.start), end = Date.parse(ctx.incident.end);
      // The price for slot t is the one fetched during that slot (fetches land seconds after the slot
      // starts), else the latest before it: so an incident starting at the first slot still has one.
      const at = (coin: string, t: number) =>
        db().prepare(`SELECT usd, change_24h, fetch_id, sampled_at FROM prices WHERE coin_id = ? AND sampled_at < ? ORDER BY sampled_at DESC LIMIT 1`).get(coin, new Date(t + m.sample_interval_min * MIN).toISOString()) as any;
      const move = (coin: string, label: string, a: number, b: number) => {
        const pa = at(coin, a), pb = at(coin, b);
        if (!pa || !pb || pa.fetch_id === pb.fetch_id) return null;
        const pct = ((pb.usd - pa.usd) / pa.usd) * 100;
        return F.ref(`${coin} move ${label}`, pct, fmt.signedPct(pct), computed(`from stored /simple/price fetches ${pa.fetch_id} and ${pb.fetch_id}`));
      };
      const out: Record<string, unknown> = {
        mandate_excuse_threshold_1h: m.excuses.market_move_pct_1h === undefined ? "none" : F.ref("mandate market-move excuse threshold", m.excuses.market_move_pct_1h, fmt.pct(m.excuses.market_move_pct_1h), computed(`mandate ${m.id}`)),
      };
      // The mandate's excuse is about a move within one hour: the largest such move inside the incident is
      // what compares with it, not the net move across a long incident.
      const largestHourly = (coin: string) => {
        const ps = db().prepare(`SELECT usd, fetch_id, sampled_at FROM prices WHERE coin_id = ? AND sampled_at >= ? AND sampled_at < ? ORDER BY sampled_at`)
          .all(coin, new Date(start - 60 * MIN).toISOString(), new Date(end).toISOString()) as any[];
        let best: { pct: number; a: any; b: any } | null = null;
        for (let j = 0, i = 0; j < ps.length; j++) {
          const tj = Date.parse(ps[j].sampled_at);
          if (tj < start) continue;
          while (i < j && Date.parse(ps[i].sampled_at) < tj - 62 * MIN) i++;
          for (let k = i; k < j && Date.parse(ps[k].sampled_at) <= tj - 55 * MIN; k++) {
            const pct = ((ps[j].usd - ps[k].usd) / ps[k].usd) * 100;
            if (!best || Math.abs(pct) > Math.abs(best.pct)) best = { pct, a: ps[k], b: ps[j] };
          }
        }
        return best ? F.ref(`${coin} largest one-hour move in the incident`, best.pct, `${fmt.signedPct(best.pct)} (${fmt.time(best.a.sampled_at)} to ${fmt.time(best.b.sampled_at)})`, computed(`from stored /simple/price fetches ${best.a.fetch_id} and ${best.b.fetch_id}`)) : null;
      };
      for (const coin of ["solana", "bitcoin", m.coin_id]) {
        const p = at(coin, start);
        out[coin] = {
          hour_before_incident: move(coin, "in the hour before the incident", start - 60 * MIN, start),
          largest_one_hour_move_in_incident: largestHourly(coin),
          net_move_over_whole_incident: move(coin, "over the whole incident", start, end),
          change_24h_at_start: p?.change_24h == null ? null : F.ref(`${coin} 24h change at incident start`, p.change_24h, fmt.signedPct(p.change_24h), fetchSource(p.fetch_id)),
        };
      }
      try {
        const r = await cg.marketChart(m.coin_id, 2);
        const fid = saveRaw(null, "agent_market_chart", m.coin_id, r, r.json.prices.length);
        const src = fetchSource(fid);
        const vols = r.json.total_volumes.map((v) => v[1]);
        out.live_market_chart = {
          latest_price: F.ref(`${m.symbol} latest price`, r.json.prices.at(-1)![1], fmt.usdPrice(r.json.prices.at(-1)![1]), src),
          two_day_change: F.ref(`${m.symbol} two-day change`, ((r.json.prices.at(-1)![1] - r.json.prices[0][1]) / r.json.prices[0][1]) * 100, fmt.signedPct(((r.json.prices.at(-1)![1] - r.json.prices[0][1]) / r.json.prices[0][1]) * 100), src),
          latest_24h_volume: F.ref(`${m.symbol} 24h volume`, vols.at(-1)!, fmt.usd(vols.at(-1)!), src),
        };
      } catch (e) {
        out.live_market_chart = { error: (e as Error).message.slice(0, 200) };
      }
      return out;
    }),
  });

  const exchangeProfile = betaZodTool({
    name: "exchange_profile",
    description: "Live CoinGecko /exchanges/{id} profile: trust score, rank and 24h volume. Low trust or thin volume makes an exchange-side cause more likely.",
    inputSchema: z.object({ exchange: z.string() }),
    run: traced(ctx, "exchange_profile", async ({ exchange }: { exchange: string }) => {
      const r = await cg.exchange(exchange);
      const fid = saveRaw(null, "agent_exchange", null, r, 1);
      const src = fetchSource(fid);
      const j = r.json as any;
      return {
        name: j.name,
        centralized: j.centralized,
        trust_score: j.trust_score == null ? null : F.ref(`${exchange} trust score`, j.trust_score, `${j.trust_score}/10`, src),
        trust_score_rank: j.trust_score_rank == null ? null : F.ref(`${exchange} trust rank`, j.trust_score_rank, `#${j.trust_score_rank}`, src),
        trade_volume_24h_btc: j.trade_volume_24h_btc == null ? null : F.ref(`${exchange} 24h volume (BTC)`, j.trade_volume_24h_btc, `${fmt.int(j.trade_volume_24h_btc)} BTC`, src),
      };
    }),
  });

  const coinNews = betaZodTool({
    name: "coin_news",
    description: "Recent news for this token from CoinGecko /news. Use it to look for a listing change, maintenance notice, hack or announcement that explains the incident.",
    inputSchema: z.object({}),
    run: traced(ctx, "coin_news", async () => {
      const r = await cg.news(m.coin_id);
      const fid = saveRaw(null, "agent_news", m.coin_id, r, null);
      const src = fetchSource(fid);
      const j = r.json as any;
      const items: any[] = Array.isArray(j) ? j : (j.data ?? j.news ?? []);
      return {
        items: items.slice(0, 8).map((it) => {
          const a = it.attributes ?? it;
          const when = a.published_at ?? a.created_at ?? a.updated_at ?? null;
          const whenIso = typeof when === "number" ? new Date(when * (when < 1e12 ? 1000 : 1)).toISOString() : when;
          return {
            title: F.ref("news headline", a.title ?? "", `“${a.title ?? ""}”`, src),
            source: a.news_site ?? a.source ?? a.author ?? null,
            published: whenIso ? F.ref("news date", whenIso, fmt.time(whenIso), src) : null,
          };
        }),
      };
    }),
  });

  const dexPools = betaZodTool({
    name: "dex_pools",
    description: "This token's largest Solana pools at the latest stored sample (CoinGecko onchain pools: reserves, 24h volume, last-hour buys and sells). Use it for DEX venue incidents.",
    inputSchema: z.object({}),
    run: traced(ctx, "dex_pools", () => {
      const r = db().prepare(`SELECT max(fetch_id) f FROM pools WHERE coin_id = ? AND sampled_at <= ?`).get(m.coin_id, ctx.incident.end) as any;
      if (!r?.f) return { note: "no pool samples" };
      const src = fetchSource(r.f);
      const rows = db().prepare(`SELECT * FROM pools WHERE fetch_id = ? ORDER BY reserve_usd DESC LIMIT 6`).all(r.f) as any[];
      return rows.map((p) => ({
        pool: p.name,
        dex: p.dex,
        reserve: p.reserve_usd == null ? null : F.ref(`${p.name} reserve`, p.reserve_usd, fmt.usd(p.reserve_usd), src),
        volume_24h: p.volume_h24_usd == null ? null : F.ref(`${p.name} 24h volume`, p.volume_h24_usd, fmt.usd(p.volume_h24_usd), src),
        buys_1h: p.buys_h1, sells_1h: p.sells_h1,
      }));
    }),
  });

  const submitFinding = betaZodTool({
    name: "submit_finding",
    description:
      "Submit your conclusion once. notice_markdown must cite every figure, date and time as {{fN}}; it is rejected if it contains a digit outside a reference. If rejected, fix the notice and call again.",
    inputSchema: FindingZ,
    run: async (input: Finding) => {
      const err = ctx.onFinding(input);
      ctx.trace.push({ tool: "submit_finding", input, output: err ?? "accepted", at: new Date().toISOString() });
      return err ? `REJECTED: ${err}` : "Accepted. You are done; reply with one short sentence.";
    },
  });

  return [venueHistory, exchangeAcrossTokens, tokenAcrossVenues, marketContext, exchangeProfile, coinNews, dexPools, submitFinding];
}
