import { test } from "node:test";
import assert from "node:assert/strict";
import { scoreInventory, type InventorySample, type Loan, type TransferRow } from "../src/sla/inventory.ts";

const T0 = Date.parse("2026-12-10T00:00:00Z");
const MIN = 60_000;
const at = (min: number) => new Date(T0 + min * MIN).toISOString();
const A = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const B = "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
const CEX = "CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC";
const OK = "DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD";

const loan: Loan = { wallets: [A, B], loaned_amount: 1000, floor_fraction: 0.9, allowlist: [OK], large_transfer_fraction: 0.05 };
const s = (min: number, wallet: string, balance: number | null): InventorySample => ({ sampled_at: at(min), wallet, balance, source: "coingecko", fetch_id: 1 });
const out = (min: number, amount: number, counterparty: string | null, wallet = A): TransferRow =>
  ({ id: `${min}-${amount}-${counterparty}`, tx_hash: `tx${min}`, block_ts: at(min), wallet, direction: "out", amount, counterparty });

test("sums wallets per slot and reports the share still held", () => {
  const r = scoreInventory(loan, [s(0, A, 600), s(1, B, 400), s(5, A, 600), s(6, B, 350)], [], T0, T0 + 10 * MIN, 5);
  assert.equal(r.slots, 2);
  assert.equal(r.covered, 2);
  assert.deepEqual(r.series.map((x) => x.total), [1000, 950]);
  assert.equal(r.last_total, 950);
  assert.equal(r.held_fraction, 0.95);
  assert.equal(r.floor, 900);
  assert.equal(r.alerts.length, 0);
});

test("a slot missing one wallet is not evidence either way", () => {
  const r = scoreInventory(loan, [s(0, A, 10), s(5, A, 600), s(6, B, 400)], [], T0, T0 + 10 * MIN, 5);
  assert.equal(r.covered, 1);
  assert.equal(r.below_floor_slots, 0);
  assert.equal(r.min_total, 1000);
});

test("one below-floor alert per dip, however long it lasts", () => {
  const bal = [1000, 800, 700, 950, 850];
  const samples = bal.flatMap((v, i) => [s(i * 5, A, v), s(i * 5, B, 0)]);
  const r = scoreInventory(loan, samples, [], T0, T0 + 25 * MIN, 5);
  assert.equal(r.below_floor_slots, 3);
  assert.deepEqual(r.alerts.map((a) => [a.kind, a.at, a.amount]), [["below_floor", at(5), 800], ["below_floor", at(20), 850]]);
  assert.equal(r.min_total, 700);
  assert.equal(r.min_at, at(10));
});

test("large outflows to unlisted addresses alert; small, allowlisted and internal moves do not", () => {
  const transfers = [
    out(1, 200, CEX), // 20% of the loan to an undeclared address: alert
    out(2, 10, CEX), // under 5% of the loan: counted, no alert
    out(3, 300, OK), // allowlisted: counted, no alert
    out(4, 500, B), // between loan wallets: ignored entirely
    out(6, 60, null), // counterparty unknown: treated as unlisted
    out(30, 900, CEX), // outside the period
  ];
  const r = scoreInventory(loan, [], transfers, T0, T0 + 10 * MIN, 5);
  assert.equal(r.outflow_total, 570);
  assert.deepEqual(r.alerts.map((a) => [a.kind, a.amount, a.counterparty]), [["unlisted_transfer", 200, CEX], ["unlisted_transfer", 60, null]]);
});

test("allowlist matching ignores case and the default threshold is 1% of the loan", () => {
  const { large_transfer_fraction: _, ...rest } = loan;
  const r = scoreInventory({ ...rest, allowlist: [CEX.toLowerCase()] }, [], [out(1, 11, CEX), out(2, 11, OK), out(3, 9, OK)], T0, T0 + 10 * MIN, 5);
  assert.deepEqual(r.alerts.map((a) => a.counterparty), [OK]);
});
