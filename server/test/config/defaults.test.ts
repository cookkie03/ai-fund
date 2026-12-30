import assert from "node:assert/strict";
import { test } from "node:test";
import { BAR_TIMEFRAMES } from "../../src/config/defaults.ts";

test("bar sizes go from the shortest to the longest", () => {
  const lengths = Object.values(BAR_TIMEFRAMES);
  assert.deepEqual(lengths, [...lengths].sort((a, b) => a - b));
  assert.equal(BAR_TIMEFRAMES["1h"], 3_600_000);
});
