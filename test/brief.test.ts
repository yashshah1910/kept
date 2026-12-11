import { test } from "node:test";
import assert from "node:assert/strict";
import { applyAmendment } from "../src/agent/brief.ts";
import { loadMandate } from "../src/sla/mandate.ts";

const m = loadMandate("kmno-illustrative", Date.parse("2026-12-10T00:00:00Z")); // the terms with Poloniex

test("a proposed change of terms is applied by code and validated, never written by the model", () => {
  const drop = applyAmendment(m, { venue: "poloniex:KMNO/USDT", change: "drop_venue", rationale: "" });
  assert.equal(drop.error, undefined);
  assert.ok(!drop.mandate!.venues.some((v) => v.venue === "poloniex:KMNO/USDT"));
  assert.equal(drop.after, "(removed from the mandate)");
  assert.ok(m.venues.some((v) => v.venue === "poloniex:KMNO/USDT"), "the input mandate is not changed");

  const depth = applyAmendment(m, { venue: "mxc:KMNO/USDT", change: "set_min_depth_2pct_usd", value: 5000, rationale: "" });
  assert.equal(depth.mandate!.venues.find((v) => v.venue === "mxc:KMNO/USDT")!.min_depth_2pct_usd, 5000);
  assert.match(depth.after, /\$5,000/);

  assert.match(applyAmendment(m, { venue: "nowhere:KMNO/USDT", change: "drop_venue", rationale: "" }).error!, /not in the mandate/);
  assert.match(applyAmendment(m, { venue: "mxc:KMNO/USDT", change: "set_max_spread_bps", rationale: "" }).error!, /needs a value/);
});
