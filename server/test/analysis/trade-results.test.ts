import assert from "node:assert/strict";
import { test } from "node:test";
import {
  hasResult,
  roundHalfEven,
  tradeDays,
  tradeFacts,
  tradePnl,
  tradeRMultiple,
} from "../../src/analysis/trade-results.ts";

const CLOSED_ROW = {
  entry_price: 10,
  exit_price: 10.125,
  qty: 1,
  initial_stop: 9.5,
  realized_pnl: null,
  exit_reason: "stop",
  opened_ts: "2026-03-02T14:30:00.000000Z",
  closed_ts: "2026-03-09T16:05:30.500000Z",
  events_json: '[{"stop_source": "calc"}]',
};

test("PnL is the realized value when stored, else computed from the prices", () => {
  assert.equal(tradePnl({ ...CLOSED_ROW, realized_pnl: 12.5 }), 12.5);
  assert.equal(tradePnl(CLOSED_ROW), 0.125);
  assert.equal(tradePnl({ ...CLOSED_ROW, exit_price: null }), null);
});

test("a win or a loss needs a known profit", () => {
  assert.equal(hasResult(null, null), true);
  assert.equal(hasResult(null, "win"), false);
  assert.equal(hasResult(1, "win"), true);
  assert.equal(hasResult(1, "loss"), false);
  assert.equal(hasResult(-1, "loss"), true);
});

test("R multiple is the PnL over the initial risk, and unknown without a stop", () => {
  assert.equal(tradeRMultiple(CLOSED_ROW, 0.125), 0.25);
  assert.equal(tradeRMultiple({ ...CLOSED_ROW, initial_stop: null }, 0.125), null);
  assert.equal(tradeRMultiple({ ...CLOSED_ROW, initial_stop: 10 }, 0.125), null);
});

test("duration in days, with fractions", () => {
  assert.equal(tradeDays(CLOSED_ROW), 7.066325231481481);
});

test("round is half to even on the exact binary value, as Python does", () => {
  const cases: [number, number, number][] = [
    [0.125, 0.12, 0.1],
    [0.375, 0.38, 0.4],
    [2.675, 2.67, 2.7],
    [-0.125, -0.12, -0.1],
    [2.5, 2.5, 2.5],
    [1.005, 1, 1],
    [123.455, 123.45, 123.5],
  ];
  for (const [value, round2, round1] of cases) {
    assert.equal(roundHalfEven(value, 2), round2, `round(${value}, 2)`);
    assert.equal(roundHalfEven(value, 1), round1, `round(${value}, 1)`);
  }
});

test("facts of a closed trade, as the agents read them", () => {
  assert.deepEqual(tradeFacts(CLOSED_ROW), {
    entry_price: 10,
    exit_price: 10.125,
    exit_reason: "stop",
    pnl: 0.12,
    multiple_of_initial_risk: 0.25,
    days: 7.1,
  });
});

test("facts say unknown for a missing exit or a placeholder stop", () => {
  const facts = tradeFacts({
    ...CLOSED_ROW,
    exit_price: null,
    events_json: '[{"stop_source": "fallback"}]',
  });
  assert.equal(facts.exit_price, "unknown");
  assert.equal(facts.pnl, "unknown");
  assert.equal(facts.multiple_of_initial_risk, "unknown");
});
