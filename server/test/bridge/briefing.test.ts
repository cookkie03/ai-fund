/** The briefing summary: written once per `since`, within the budget, and announced. */
import assert from "node:assert/strict";
import test from "node:test";

import { briefing } from "../../src/runtime/reads/briefing.ts";
import { bridgeDesk, NOW } from "./desk.ts";

const SINCE = "2026-05-01T00:00:00Z";

/** Puts one alert in the briefing. */
function alert(desk: ReturnType<typeof bridgeDesk>) {
  desk.db.run("INSERT INTO inbox (kind, text, ts) VALUES ('alert', 'Broken', ?)", NOW.toISOString());
}

test("callers for the same time share one model call, and the cockpit is told", async () => {
  const usage = { prompt_tokens: 321, completion_tokens: 12, cost: 0.0007 };
  const desk = bridgeDesk([{ content: "One alert.", usage }]);
  alert(desk);
  await Promise.all([desk.bridge.ensureBriefingSummary(SINCE), desk.bridge.ensureBriefingSummary(SINCE)]);
  await desk.bridge.ensureBriefingSummary(SINCE);

  assert.equal(desk.harness.calls.length, 1);
  const { tools, messages } = desk.harness.calls[0]!;
  assert.equal(tools.length, 0);
  assert.match(messages[0]!.content!, /^Write the operator's briefing.*Facts:\n1 alerts recorded\./s);
  assert.equal(briefing(desk.context, { since: SINCE }).summary_text, "One alert.");
  assert.deepEqual(desk.published("briefing.updated").map((event) => event.payload), [{ since: SINCE }]);
  assert.deepEqual(desk.db.all("SELECT cost, prompt_hash FROM llm_calls").map((row) => ({ ...row })), [
    { cost: 0.0007, prompt_hash: "briefing_summary" },
  ]);
});

test("a failing model gives the plain facts, and a spent budget writes nothing", async () => {
  const desk = bridgeDesk([new Error("down")]);
  alert(desk);
  await desk.bridge.ensureBriefingSummary(SINCE);
  assert.equal(briefing(desk.context, { since: SINCE }).summary_text, "1 alerts recorded.");

  desk.db.run(
    "INSERT INTO llm_calls (agent, model, tokens_in, tokens_out, cost, duration_ms, ts) " +
      "VALUES ('bridge', 'm', 1, 1, 10, 1, ?)", NOW.toISOString(),
  );
  await desk.bridge.ensureBriefingSummary("2026-05-02T00:00:00Z");
  assert.equal(briefing(desk.context, { since: "2026-05-02T00:00:00Z" }).summary_text, null);
});

test("the mark of a seen briefing is saved and announced once", async () => {
  const desk = bridgeDesk();
  const result = await desk.execute("mark_briefing_seen", { ts: SINCE }, "cockpit");
  assert.deepEqual(result.data, { since: SINCE });
  assert.equal(desk.published("briefing.updated").length, 1);
});
