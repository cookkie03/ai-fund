import assert from "node:assert/strict";
import { test } from "node:test";
import * as names from "../../src/config/env.ts";

test("every variable of the product has the AI_FUND prefix", () => {
  const values = Object.values(names).filter((value) => typeof value === "string");
  assert.equal(values.length, 9);
  for (const value of values) assert.match(value, /^AI_FUND_/);
});
