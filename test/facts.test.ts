import { test } from "node:test";
import assert from "node:assert/strict";
import { FactRegistry, renderNotice, verifyNotice } from "../src/agent/facts.ts";

const reg = () => {
  const r = new FactRegistry();
  r.add("spread", 6.4, "6.40%", { kind: "coingecko", url: "u", fetch_id: 1 });
  r.add("depth", 0, "$0", { kind: "coingecko", url: "u", fetch_id: 1 });
  r.add("start", "2026-12-10T19:25:00Z", "2026-12-10 19:25 UTC", { kind: "computed" });
  return r;
};

test("verifier accepts a notice whose figures are all references", () => {
  const v = verifyNotice("Spread was {{f1}} and ±2% depth {{f2}} from {{f3}}; 24h volume stayed high.", reg());
  assert.equal(v.ok, true, v.errors.join());
  assert.deepEqual(v.refs, ["f1", "f2", "f3"]);
});

test("verifier rejects typed digits, unknown and malformed references", () => {
  assert.equal(verifyNotice("Spread was 6.4% wide.", reg()).ok, false);
  assert.match(verifyNotice("Spread was 6.4% wide.", reg()).errors[0], /"6\.4%"/);
  assert.equal(verifyNotice("Since {{f9}}.", reg()).ok, false);
  assert.equal(verifyNotice("Since {{ f1 }} ok", reg()).ok, true);
  assert.equal(verifyNotice("Since {{x1}}.", reg()).ok, false);
  assert.equal(verifyNotice("1. first item", reg()).ok, false, "numbered lists are digits too");
});

test("renderer fills references from the registry and leaves unknown ones visible", () => {
  assert.equal(renderNotice("Spread {{f1}}, depth {{f2}}, {{f7}}", reg()), "Spread 6.40%, depth $0, {{f7}}");
  assert.equal(renderNotice("{{f1}}", reg(), (f) => `[${f.display}](#${f.id})`), "[6.40%](#f1)");
});

test("ref() skips missing and non-finite values", () => {
  const r = new FactRegistry();
  assert.equal(r.ref("x", null, "", { kind: "computed" }), null);
  assert.equal(r.ref("x", Number.NaN, "", { kind: "computed" }), null);
  assert.deepEqual(r.ref("x", 0, "$0", { kind: "computed" }), { ref: "f1", shows: "$0" });
});

test("verifier rejects quantities written as words but allows ordinary prose", () => {
  const v = verifyNotice("Spread was three times wider and depth fell by half; it doubled.", reg());
  assert.equal(v.ok, false);
  assert.match(v.errors[0], /"three".*"half".*"doubled"/);
  assert.equal(verifyNotice("No one else on the venue; a single exchange was affected at {{f3}}.", reg()).ok, true);
});

test("verifier also catches zero, quarters and thirds, and digits from other scripts", () => {
  assert.equal(verifyNotice("Depth fell to zero.", reg()).ok, false);
  assert.equal(verifyNotice("About two thirds of venues; a quarter of the time.", reg()).ok, false);
  assert.equal(verifyNotice("Spread was ٣٫٢ wide.", reg()).ok, false, "Arabic-Indic digits");
  assert.equal(verifyNotice("Spread was ３％ wide.", reg()).ok, false, "full-width digits");
});

test("ordinal fractions need a fact; ±2% band wording is allowed but a bare -2% move is not", () => {
  assert.equal(verifyNotice("A fifth of the samples were stale.", reg()).ok, false);
  assert.equal(verifyNotice("Depth on the -2% side was thin at {{f3}}.", reg()).ok, true);
  assert.equal(verifyNotice("SOL fell -2% in the hour.", reg()).ok, false);
});
