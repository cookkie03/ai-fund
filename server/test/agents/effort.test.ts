/** Effort levels come from the provider when it declares them. */

import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { closestEffort, providerEfforts } from "../../src/agents/effort.ts";

test("the closest supported level", () => {
  const cases: [string, string[], string][] = [
    ["medium", ["high", "medium", "low"], "medium"],
    ["medium", ["xhigh", "high"], "high"],
    ["medium", ["high", "low"], "low"], // equally near: the cheaper one
    ["low", ["high", "none"], "high"], // "none" would switch reasoning off
    ["medium", [], "medium"],
    ["medium", ["turbo"], "medium"],
  ];
  for (const [wanted, supported, expected] of cases) {
    assert.equal(closestEffort(wanted, supported), expected, `${wanted} in ${supported}`);
  }
});

test("only what the provider declares is read", async () => {
  let body: unknown;
  await using server = createServer((_request, response) => response.end(JSON.stringify(body)));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  const cases: [unknown, string[]][] = [
    [{ data: [{ id: "m", reasoning: { supported_efforts: ["high", "low"] } }] }, ["high", "low"]],
    [{ data: [{ id: "m", reasoning: { supported_efforts: null } }] }, []],
    [{ data: [{ id: "m" }] }, []],
    [{ data: [{ id: "other" }] }, []],
    [{ error: "not here" }, []],
    [[], []],
  ];
  for (const [answer, expected] of cases) {
    body = answer;
    assert.deepEqual(await providerEfforts(url, "k", "m"), expected, JSON.stringify(answer));
  }
});

test("an unreachable model list does not stop the agent", async () => {
  assert.deepEqual(await providerEfforts("http://127.0.0.1:1/v1", "k", "m"), []);
});
