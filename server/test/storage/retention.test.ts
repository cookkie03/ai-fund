import assert from "node:assert/strict";
import { test } from "node:test";
import { type OfficeDb, openOfficeDb } from "../../src/storage/office-db.ts";
import { logLlmCall, logToolCall } from "../../src/storage/office/logs.ts";
import { runRetentionJob } from "../../src/storage/retention.ts";
import { newPath } from "./fixtures/office.ts";

const TODAY = new Date("2026-11-18T12:00:00Z");
// Cutoffs for TODAY: text 2026-08-20 (90 days) and 2026-05-22 (180 days), weekly 2021-11-14, monthly 2016-11-18.

function bar(db: OfficeDb, ts: string, interval: string, [o, h, l, c, v]: number[]): void {
  db.run(
    "INSERT INTO prices_ohlcv (symbol, ts, interval, o, h, l, c, v, source, fetched_at) " +
      "VALUES ('AAPL', ?, ?, ?, ?, ?, ?, ?, 'test', '2026-11-18')",
    ts, interval, o, h, l, c, v,
  );
}

/** The stored price bars as rows of values. */
const bars = (db: OfficeDb) =>
  db.all("SELECT interval, ts, o, h, l, c, v FROM prices_ohlcv ORDER BY ts").map((row) => Object.values(row));

test("old texts are dropped and recent ones stay", () => {
  const db = openOfficeDb(newPath());
  for (const [headline, day] of [["old", "2026-08-20"], ["recent", "2026-08-21"]] as const) {
    db.run(
      "INSERT INTO news (headline, full_text, published_at, source, fetched_at) VALUES (?, 'text', ?, 't', ?)",
      headline, day, day,
    );
  }
  for (const day of ["2026-05-22", "2026-05-23"]) {
    logLlmCall(db, { agent: "pm", model: "m", tokensIn: 1, tokensOut: 1, cost: 0, durationMs: 1, ts: `${day}T10:00:00Z` });
    logToolCall(db, { agent: "pm", tool: "t", params: { a: 1 }, ts: `${day}T10:00:00Z` });
  }
  db.run("INSERT INTO blobs VALUES ('h', x'00')");
  db.run("UPDATE llm_calls SET prompt_blob = 'h'");

  const stats = runRetentionJob(db, { today: TODAY });

  assert.deepEqual(stats, {
    compacted_news: 1, compacted_llm: 1, compacted_tools: 1, downsampled_hourly: 0, downsampled_daily: 0,
  });
  assert.deepEqual(db.all("SELECT full_text FROM news ORDER BY id"), [{ full_text: null }, { full_text: "text" }]);
  assert.deepEqual(db.all("SELECT prompt_blob FROM llm_calls ORDER BY id"), [{ prompt_blob: null }, { prompt_blob: "h" }]);
  assert.deepEqual(db.all("SELECT params_json, compacted FROM tool_calls ORDER BY id"), [
    { params_json: "{}", compacted: 1 }, { params_json: '{"a":1}', compacted: 0 },
  ]);
  assert.equal(runRetentionJob(db, { today: TODAY }).compacted_tools, 0);
});

test("old hourly bars become one daily bar", () => {
  const db = openOfficeDb(":memory:");
  bar(db, "2026-08-20T15:30:00Z", "1h", [392, 398, 391, 397, 300]);
  bar(db, "2026-08-20T09:30:00Z", "60m", [390, 395, 389, 392, 200]);
  bar(db, "2026-08-21T10:00:00Z", "1h", [400, 402, 399, 401, 100]);

  assert.equal(runRetentionJob(db, { today: TODAY }).downsampled_hourly, 2);

  assert.deepEqual(bars(db), [
    ["1d", "2026-08-20T00:00:00Z", 390, 398, 389, 397, 500],
    ["1h", "2026-08-21T10:00:00Z", 400, 402, 399, 401, 100],
  ]);
});

test("old daily bars become weekly, older ones monthly, never named like minute bars", () => {
  const db = openOfficeDb(":memory:");
  bar(db, "2016-11-10T00:00:00Z", "1d", [100, 105, 99, 102, 2000]);
  bar(db, "2016-11-18T00:00:00Z", "1d", [102, 108, 101, 107, 3000]);
  bar(db, "2021-11-09T00:00:00Z", "1d", [140, 145, 138, 142, 500]);
  bar(db, "2021-11-11T00:00:00Z", "1d", [142, 148, 141, 146, 600]);
  bar(db, "2021-11-19T00:00:00Z", "1d", [150, 155, 149, 153, 1000]);

  assert.equal(runRetentionJob(db, { today: TODAY }).downsampled_daily, 4);

  assert.deepEqual(bars(db), [
    ["1mo", "2016-11-01", 100, 108, 99, 107, 5000],
    ["1w", "2021-11-08", 140, 148, 138, 146, 1100],
    ["1d", "2021-11-19T00:00:00Z", 150, 155, 149, 153, 1000],
  ]);
});

test("a week is merged only when all of it is old", () => {
  const db = openOfficeDb(":memory:");
  for (let i = 0; i < 5; i++) bar(db, `2021-11-${15 + i}T00:00:00Z`, "1d", [100 + i, 101 + i, 99 + i, 100 + i, 10]);
  for (const day of ["2026-11-16", "2026-11-19", "2026-11-23"]) runRetentionJob(db, { today: new Date(day) });
  assert.deepEqual(bars(db), [["1w", "2021-11-15", 100, 105, 99, 104, 50]]);
});

test("29 February looks back to 28 February in a common year", () => {
  const db = openOfficeDb(":memory:");
  bar(db, "2023-02-22T00:00:00Z", "1d", [1, 1, 1, 1, 1]);
  runRetentionJob(db, { today: new Date("2028-02-29"), policy: { dailyYears: 5, weeklyYears: 10, hourlyDays: 90, newsFullTextDays: 90, llmContentDays: 180 } });
  assert.deepEqual(bars(db), [["1w", "2023-02-20", 1, 1, 1, 1, 1]]);
});
