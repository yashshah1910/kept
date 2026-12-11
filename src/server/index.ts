/**
 * Kept dashboard. npm run dashboard → http://localhost:4747
 * It scores stored samples, shows investigations and the settlement ledger, and serves the raw CoinGecko
 * responses behind every figure. It changes nothing it reads; its only writes are by-hash copies of
 * investigation files (data/investigations/<id>/by-hash/), which are immutable and skipped in replay.
 */
import { createServer, type ServerResponse } from "node:http";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { join, resolve, relative } from "node:path";
import { DATA_DIR, ROOT } from "../env.ts";
import { db } from "../store.ts";
import { loadTokens } from "../config.ts";
import { listMandates, loadMandate } from "../sla/mandate.ts";
import { standardMandate } from "../sla/standard.ts";
import { buildReport, closedPeriods, currentPeriod, defaultPeriod, type Report } from "../report.ts";
import { fromMicro, isWashLike } from "../sla/score.ts";
import { reclassShift, requiredApprovals, verdictOverrides } from "../settle/plan.ts";
import { corroborator } from "../settle/corroborate.ts";
import { explainError, investigationPath, type Investigation } from "../agent/investigate.ts";
import { readBrief } from "../agent/brief.ts";
import { loadState } from "../settle/squads.ts";
import type { Mandate } from "../sla/types.ts";

if (process.env.KEPT_REPLAY === "1" && !existsSync(join(DATA_DIR, "kept.sqlite"))) {
  console.error(`No recorded data in ${DATA_DIR}. Run \`npm run export-demo\` first, or use \`npm run dashboard\` with a running collector.`);
  process.exit(1);
}

const PORT = Number(process.env.PORT ?? 4747);
const PUBLIC = join(ROOT, "src/server/public");
const cache = new Map<string, { at: number; body: string }>();

function cached(key: string, ttlMs: number, fn: () => unknown): string {
  const c = cache.get(key);
  if (c && Date.now() - c.at < ttlMs) return c.body;
  const body = JSON.stringify(fn(), (_k, v) => (typeof v === "bigint" ? v.toString() : v));
  cache.set(key, { at: Date.now(), body });
  return body;
}

const STATUS_CODE = { ok: 0, breach: 1, excused: 2, no_data: 3 } as const;

function compactReport(r: Report) {
  return {
    period: r.period,
    sha256: r.sha256 ?? null,
    uptime: r.score.uptime,
    coverage: r.score.coverage,
    payout: { ...r.score.payout, payable: fromMicro(r.score.payout.payable_micro), withheld: fromMicro(r.score.payout.withheld_micro) },
    outages_over_limit: r.score.outages_over_limit,
    incidents: r.incidents,
    venues: r.score.venues.map((v) => ({
      venue: v.venue,
      weight: v.weight,
      uptime: v.uptime,
      coverage: v.coverage,
      counts: v.counts,
      longest_outage_min: v.longest_outage_min,
      median_spread_pct: v.median_spread_pct,
      median_min_depth_usd: v.median_min_depth_usd,
      wash_flag: v.wash_flag,
      slot0: v.slots[0]?.slot ?? null,
      // One char per 5-minute slot: 0 ok, 1 breach, 2 excused, 3 no data.
      strip: v.slots.map((s) => STATUS_CODE[s.status]).join(""),
      // Reasons only for non-ok slots, keyed by index, to keep the payload small.
      reasons: Object.fromEntries(v.slots.map((s, i) => [i, s]).filter(([, s]: any) => s.status !== "ok").map(([i, s]: any) => [i, s.reasons.join("; ")])),
    })),
  };
}

function investigationsFor(m: Mandate, r: Report) {
  return r.incidents.map((inc) => {
    const p = investigationPath(m, inc);
    const inv: Investigation | null = existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : null;
    const check = inv?.finding?.classification === "excused" ? corroborator(m)(inc) : null;
    const error = inv?.error && (process.env.KEPT_REPLAY === "1" ? "The investigation could not run when this was recorded (no Anthropic credential at the time)." : explainError(inv.error));
    return { incident: inc, investigation: inv && inv.error ? { ...inv, error } : inv, code_check: check && { ok: check.ok, basis: check.basis } };
  });
}

function latestGrid(m: Mandate) {
  const last = db().prepare(`SELECT max(fetch_id) f FROM tickers WHERE coin_id = ?`).get(m.coin_id) as any;
  if (!last?.f) return null;
  const ev = db().prepare(`SELECT id, url, fetched_at, sha256, raw_path FROM fetches WHERE id = ?`).get(last.f) as any;
  const rows = db().prepare(`SELECT venue, exchange_name, pair, is_dex, spread_pct, depth_up_usd, depth_down_usd, volume_usd, is_stale, last_fetch_at, rank, fetch_id
    FROM tickers WHERE coin_id = ? AND fetch_id IN (SELECT id FROM fetches WHERE coin_id = ? AND kind LIKE 'tickers_%' AND run_id = (SELECT run_id FROM fetches WHERE id = ?))
    ORDER BY volume_usd DESC`).all(m.coin_id, m.coin_id, last.f) as any[];
  return {
    evidence: ev,
    venues: rows.map((r) => {
      const ob = m.venues.find((v) => v.venue === r.venue);
      const thin = r.depth_up_usd == null || r.depth_down_usd == null ? null : Math.min(r.depth_up_usd, r.depth_down_usd);
      return {
        ...r,
        in_mandate: !!ob,
        meets: ob && !r.is_stale && r.spread_pct != null && thin != null ? r.spread_pct <= ob.max_spread_bps / 100 && thin >= ob.min_depth_2pct_usd : null,
        vol_to_depth: thin == null || !r.volume_usd ? null : thin === 0 ? "inf" : r.volume_usd / thin,
        wash_flag: !r.is_dex && isWashLike(r.volume_usd, thin, m.wash_ratio),
      };
    }),
  };
}

function overview(id: string, asked: "current" | "closed" | "auto" = "auto") {
  let m = loadMandate(id);
  // The open settlement period so far (from the first sample if collection began inside it), or the
  // latest closed one: what the agent settled or is waiting on.
  const lastClosed = closedPeriods(m).at(-1);
  // Unasked, show the closed period while the open one has under three hours of data (just after midnight).
  const open = currentPeriod(m);
  const view = asked === "auto" ? (lastClosed && open.end - open.start < 3 * 3600_000 ? "closed" : "current") : asked;
  const cur = view === "closed" && lastClosed ? { ...lastClosed, periodStart: lastClosed.start, periodEnd: lastClosed.end } : currentPeriod(m);
  const { start, end } = cur;
  m = loadMandate(id, start); // the terms in force for the period shown
  const base = buildReport(m, start, end);
  const items = investigationsFor(m, base);
  const { excused, unresolved, applied } = verdictOverrides(m, items, corroborator(m));
  const final = excused.size ? buildReport(m, start, end, excused) : base;
  // What would block settling this period now, by the rule settlement and verify share.
  const retainerMicro = base.score.payout.payable_micro + base.score.payout.withheld_micro;
  const guardrails = requiredApprovals(m, final, unresolved.length, reclassShift(base.score.payout.payable_micro, final.score.payout.payable_micro, retainerMicro));
  // Say why each incident is unresolved: not yet investigated, a human asked for, or still running past
  // the investigation (the agent re-investigates those as they grow and once the period closes).
  const ranOn = unresolved.filter((u) => /ran on/.test(u.reason)).length;
  if (ranOn) {
    const g = guardrails.find((x) => x.flag === "--accept-unresolved");
    const rest = unresolved.length - ranOn;
    if (g) g.reason = `${ranOn} incident(s) ran on after Claude investigated them${view === "current" ? "; the agent re-investigates once the run has grown by an hour and by half its length, and again when the period closes" : ""}${rest ? `, and ${rest} more ${rest === 1 ? "is" : "are"} not resolved (${[...new Set(unresolved.filter((u) => !/ran on/.test(u.reason)).map((u) => u.reason))].join("; ")})` : ""}. Unresolved incidents block settlement unless a human passes --accept-unresolved.`;
  }
  // The open period is scored from the first sample; at close it is scored over the whole period. If Kept
  // started collecting partway through, say now that it will close as thin evidence.
  const fullCoverageCap = (cur.periodEnd - start) / (cur.periodEnd - cur.periodStart);
  if (view === "current" && fullCoverageCap < m.payout.min_coverage && !guardrails.some((g) => g.flag === "--accept-thin-evidence"))
    guardrails.push({ flag: "--accept-thin-evidence", reason: `Kept began collecting partway through this period, so at most ${Math.round(fullCoverageCap * 100)}% of it can be covered: it will close as thin evidence, and a human must pass --accept-thin-evidence.` });
  const ledgerP = join(DATA_DIR, "settlements", `${m.id}.json`);
  return {
    mandate: m,
    replay: process.env.KEPT_REPLAY === "1" && existsSync(join(DATA_DIR, "REPLAY.json")) ? JSON.parse(readFileSync(join(DATA_DIR, "REPLAY.json"), "utf8")) : null,
    heartbeat: existsSync(join(DATA_DIR, "heartbeat.json")) ? JSON.parse(readFileSync(join(DATA_DIR, "heartbeat.json"), "utf8")) : null,
    runs: db().prepare(`SELECT count(*) n, sum(ok) ok, min(started_at) first, max(started_at) last FROM runs`).get(),
    base: compactReport(base),
    final: compactReport(final),
    investigations: items,
    unresolved,
    verdicts: applied,
    grid: latestGrid(m),
    ledger: existsSync(ledgerP) ? JSON.parse(readFileSync(ledgerP, "utf8")) : {},
    squads: loadState(),
    guardrails,
    // Claude's decision brief for a held closed period (drafted by the agent or `npm run brief`).
    brief: (() => {
      if (!(view === "closed" && lastClosed) || !guardrails.length) return null;
      const b = readBrief(m, new Date(start).toISOString());
      if (!b?.draft) return null;
      // Is it about the period's latest settlement report (a new investigation makes a new one)?
      const stamp = (t: number) => new Date(t).toISOString().replace(/[:.]/g, "");
      const dir = join(DATA_DIR, "reports", m.id);
      const latest = (existsSync(dir) ? readdirSync(dir) : []).filter((f) => f.startsWith(`${stamp(start)}_${stamp(end)}_`))
        .map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")) as Report).sort((x, y) => Date.parse(y.generated_at) - Date.parse(x.generated_at))[0];
      return { draft: b.draft, facts: b.facts, amendment: b.amendment, model: b.model, at: b.finished_at, same_report: !latest || latest.sha256 === b.report_sha256 };
    })(),
    view: view === "closed" && lastClosed ? "closed" : "current",
    closed_available: !!lastClosed,
    period: { start: new Date(start).toISOString(), end: new Date(end).toISOString(), period_start: new Date(cur.periodStart).toISOString(), period_end: new Date(cur.periodEnd).toISOString(), hours: m.settlement_period_hours ?? 24 },
    notices: readNotices(25),
    inventory: final.inventory ? { ...final.inventory, series: final.inventory.series.slice(-288) } : null,
  };
}

/** The agent's latest notices, newest first, from data/notices.log. */
function readNotices(n: number) {
  const p = join(DATA_DIR, "notices.log");
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf8")
    .split(/^--- /m)
    .filter(Boolean)
    .map((chunk) => {
      const [head, ...rest] = chunk.split("\n");
      const m = /^(\S+) \[(\w+)\]/.exec(head);
      return { at: m?.[1] ?? null, level: m?.[2] ?? "info", text: rest.join("\n").trim() };
    })
    .slice(-n)
    .reverse();
}

function league() {
  return loadTokens().map((t) => {
    const m = standardMandate(t);
    if (!m) return { symbol: t.symbol, coin_id: t.coin_id, venues: 0 };
    const { start, end } = defaultPeriod(m);
    const r = buildReport(m, start, end);
    return {
      symbol: t.symbol,
      coin_id: t.coin_id,
      venues: m.venues.length,
      uptime: r.score.uptime,
      coverage: r.score.coverage,
      payable_fraction: r.score.payout.fraction,
      basis: r.score.payout.basis,
      worst: [...r.score.venues].filter((v) => v.uptime !== null).sort((a, b) => a.uptime! - b.uptime!)[0]?.venue ?? null,
      wash_flags: r.score.venues.filter((v) => v.wash_flag).map((v) => v.venue),
      per_venue: r.score.venues.map((v) => ({ venue: v.venue, uptime: v.uptime, median_spread_pct: v.median_spread_pct, median_min_depth_usd: v.median_min_depth_usd })),
      period: r.period,
    };
  }).sort((a: any, b: any) => (b.uptime ?? -1) - (a.uptime ?? -1));
}

function raw(fetchId: number, rank?: number) {
  const f = db().prepare(`SELECT id, kind, coin_id, url, fetched_at, sha256, raw_path FROM fetches WHERE id = ?`).get(fetchId) as any;
  if (!f) return null;
  const abs = resolve(DATA_DIR, f.raw_path);
  if (relative(DATA_DIR, abs).startsWith("..")) return null;
  // The replay carries raw files only for the token's own evidence; other tokens' responses stay in the live data.
  if (!existsSync(abs)) return { fetch: f, response: null, note: "This raw response is not included in this data folder (the replay keeps only the files its reports cite)." };
  const body = gunzipSync(readFileSync(abs)).toString("utf8");
  let json: any = JSON.parse(body);
  if (rank && Array.isArray(json.tickers)) {
    const page = Number(/tickers_p(\d+)/.exec(f.kind)?.[1] ?? 1);
    json = { ticker: json.tickers[rank - 1 - (page - 1) * 100] ?? null, note: `tickers[${rank - 1 - (page - 1) * 100}] of this response` };
  }
  return { fetch: f, response: json };
}

function send(res: ServerResponse, code: number, body: string, type = "application/json") {
  res.writeHead(code, { "content-type": `${type}; charset=utf-8`, "cache-control": "no-store" });
  res.end(body);
}

createServer((req, res) => {
  const u = new URL(req.url ?? "/", "http://localhost");
  try {
    if (u.pathname === "/api/mandates") return send(res, 200, JSON.stringify(listMandates()));
    if (u.pathname === "/api/overview") {
      const id = u.searchParams.get("mandate") ?? listMandates()[0];
      if (!/^[a-z0-9-]+$/.test(id)) return send(res, 400, '{"error":"bad mandate id"}');
      const q = u.searchParams.get("view");
      const view = q === "closed" || q === "current" ? q : "auto";
      return send(res, 200, cached(`ov:${id}:${view}`, 30_000, () => overview(id, view)));
    }
    if (u.pathname === "/api/league") return send(res, 200, cached("league", 120_000, league));
    if (u.pathname === "/api/raw") {
      const r = raw(Number(u.searchParams.get("fetch")), Number(u.searchParams.get("rank")) || undefined);
      return r ? send(res, 200, JSON.stringify(r, null, 2)) : send(res, 404, '{"error":"not found"}');
    }
    if (u.pathname === "/" || u.pathname === "/index.html") return send(res, 200, readFileSync(join(PUBLIC, "index.html"), "utf8"), "text/html");
    const file = resolve(PUBLIC, "." + u.pathname);
    if (!relative(PUBLIC, file).startsWith("..") && existsSync(file) && readdirSync(PUBLIC).includes(relative(PUBLIC, file))) {
      const type = file.endsWith(".js") ? "text/javascript" : file.endsWith(".css") ? "text/css" : file.endsWith(".svg") ? "image/svg+xml" : "text/plain";
      return send(res, 200, readFileSync(file, "utf8"), type);
    }
    send(res, 404, "not found", "text/plain");
  } catch (e) {
    send(res, 500, JSON.stringify({ error: (e as Error).message }));
  }
}).listen(PORT, process.env.HOST ?? "127.0.0.1", () => console.log(`Kept dashboard on http://localhost:${PORT}`));
