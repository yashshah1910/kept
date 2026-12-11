import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A data directory of its own, set before the modules that read KEPT_DATA_DIR are loaded.
const dir = mkdtempSync(join(tmpdir(), "kept-snap-"));
process.env.KEPT_DATA_DIR = dir;
const { verdictOverrides } = await import("../src/settle/plan.ts");
const { investigationPath } = await import("../src/agent/investigate.ts");

const T0 = Date.parse("2026-12-10T00:00:00Z");
const MIN = 60_000;
const m = {
  id: "t", name: "t", illustrative: true, coin_id: "c", symbol: "C", mint: "x", sample_interval_min: 5,
  venues: [{ venue: "v", max_spread_bps: 50, min_depth_2pct_usd: 1000 }],
  uptime_target: 0.95, max_outage_min: 60, freshness_max_min: 30, incident_min_minutes: 30, excuses: {},
  payout: { retainer_usdc: 1000, full_at: 0.95, zero_at: 0.8, min_coverage: 0.9, default_fraction: 0.5 },
} as any;
const out = { venue: "v", start: new Date(T0 + 30 * MIN).toISOString(), end: new Date(T0 + 60 * MIN).toISOString(), minutes: 30, slots: 6 };
const inv = {
  kind: "kept.investigation", mandate_id: "t", illustrative: true, incident: out, started_at: "", finished_at: "", model: "m",
  finding: { classification: "mm_breach", confidence: "high", headline: "", notice_markdown: "", cause: "" },
  rendered_notice: null, rendered_headline: null, facts: [], trace: [], thinking_summaries: [],
  usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, requests: 0 },
} as any;

test("a stale verdict is cited by an immutable by-hash copy, so a later re-investigation cannot break the report", () => {
  const p = investigationPath(m, out);
  mkdirSync(join(dir, "investigations", "t"), { recursive: true });
  const body = JSON.stringify(inv);
  writeFileSync(p, body);
  const grown = { ...out, end: new Date(T0 + 90 * MIN).toISOString(), minutes: 60, slots: 12 };
  const r = verdictOverrides(m, [{ incident: grown, investigation: inv }]);
  const v = r.applied[0];
  assert.equal(v.note, "stale: incident grew");
  assert.match(v.file, /by-hash\/[0-9a-f]{64}\.json$/);
  assert.ok(v.sha256);
  // The incident's own file is rewritten by the next investigation; the cited copy is not.
  writeFileSync(p, JSON.stringify({ ...inv, incident: grown }));
  assert.equal(readFileSync(join(dir, v.file), "utf8"), body);
});

test("venue_record lists one venue's verdicts across periods, oldest first; adoption steps never overwrite kept terms", async () => {
  const { venueRecord, briefMarkdown } = await import("../src/agent/brief.ts");
  const at = (d: string) => ({ ...out, start: `${d}T00:00:00.000Z`, end: `${d}T05:00:00.000Z` });
  writeFileSync(join(dir, "investigations", "t", "v_b.json"), JSON.stringify({ ...inv, incident: at("2026-12-11") }));
  writeFileSync(join(dir, "investigations", "t", "v_a.json"), JSON.stringify({ ...inv, incident: at("2026-12-10") }));
  writeFileSync(join(dir, "investigations", "t", "w_a.json"), JSON.stringify({ ...inv, incident: { ...at("2026-12-10"), venue: "w" } }));
  const xs = venueRecord(m, "v");
  const starts = xs.map((x: any) => x.incident.start);
  assert.deepEqual(starts, [...starts].sort(), "oldest first");
  assert.ok(starts.includes("2026-12-10T00:00:00.000Z") && starts.includes("2026-12-11T00:00:00.000Z"));
  assert.ok(xs.every((x: any) => x.incident.venue === "v"), "only the venue asked for");

  const b = {
    rendered: { summary: "S", decisions: [], note_to_market_maker: null },
    amendment: { venue: "v", change: "drop_venue", rationale: "", rationale_rendered: "R", effective_from: "2026-12-12", current_file: "config/mandates/t.yaml", history_file: "config/mandates/history/t.until-2026-12-12.yaml", history_exists: true, before: "B", after: "A", already_in_force: false },
  } as any;
  assert.match(briefMarkdown(b), /make the change in config\/mandates\/t\.yaml only/);
  assert.doesNotMatch(briefMarkdown(b), /copy config/);
  b.amendment.history_exists = false;
  assert.match(briefMarkdown(b), /copy config\/mandates\/t\.yaml to config\/mandates\/history\/t\.until-2026-12-12\.yaml/);
});
