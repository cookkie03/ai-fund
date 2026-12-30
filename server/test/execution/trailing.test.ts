import assert from "node:assert/strict";
import { test } from "node:test";

import { dec } from "../../src/decimal.ts";
import { nextTrailingStop, trailingState, type TrailingState } from "../../src/execution/trailing.ts";

/** A state with entry 100 and ATR 2: the trailing stop starts at 103. */
function state(change: { active?: boolean; highest?: number; stop?: number; kTrail?: number } = {}): TrailingState {
  return {
    entry: dec(100), atr: dec(2), kTrailAct: dec("1.5"), kTrail: dec(change.kTrail ?? 1),
    active: change.active ?? false, highest: dec(change.highest ?? 100), stop: dec(change.stop ?? 96),
  };
}

test("the stop follows the price only after activation and never goes down", () => {
  // [name, state, price, ATR override, then active, highest, stop, changed]
  const cases = [
    ["below the threshold", state(), 102, null, false, "102", "96", false],
    ["a fall before activation", state({ highest: 102 }), 98, null, false, "102", "96", false],
    ["activation at the threshold", state({ highest: 101 }), 103, null, true, "103", "101", true],
    ["break-even floor", state({ kTrail: 3 }), 103, null, true, "103", "100", true],
    ["a higher price", state({ active: true, highest: 103, stop: 101 }), 106, null, true, "106", "104", true],
    ["a pull back", state({ active: true, highest: 106, stop: 104 }), 103, null, true, "106", "104", false],
    ["a new ATR", state({ active: true, highest: 106, stop: 104 }), 108, "1.5", true, "108", "106.5", true],
    ["cents, a half up", state({ active: true }), "106.005", null, true, "106.005", "104.01", true],
  ] as const;
  for (const [name, before, price, atr, active, highest, stop, changed] of cases) {
    const after = nextTrailingStop(before, price, atr);
    assert.deepEqual(
      [after.state.active, after.state.highest.toString(), after.state.stop.toString(), after.stopChanged],
      [active, highest, stop, changed],
      name,
    );
    assert.equal(after.state.atr.toString(), atr ?? "2", name);
  }
});

test("invalid prices and states are refused", () => {
  assert.throws(() => nextTrailingStop(state(), 0), /price/);
  assert.throws(() => nextTrailingStop(state(), 101, -1), /atr/);
  for (const [field, message] of [["entry", /entry/], ["atr", /atr/], ["kTrailAct", /k_trail_act/], ["kTrail", /k_trail/]] as const) {
    assert.throws(() => trailingState({ ...state(), [field]: dec(0) }), message);
  }
});
