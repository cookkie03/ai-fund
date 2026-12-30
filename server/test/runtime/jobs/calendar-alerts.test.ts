import assert from "node:assert/strict";
import { test } from "node:test";
import { earningsAlertJob, macroAlertJob } from "../../../src/runtime/jobs/calendar-alerts.ts";
import type { DataRow } from "../../../src/tools/market-data.ts";
import { jobWorld } from "./world.ts";

const NOW = new Date("2026-01-05T10:00:00Z");

/** An office holding the given tickers, whose vendor knows these report dates. */
function earningsWorld(earnings: Record<string, DataRow[] | Error>, held: string[]) {
  const desk = jobWorld({
    now: NOW,
    marketData: {
      earningsDates: async (symbol) => {
        const found = earnings[symbol] ?? [];
        if (found instanceof Error) throw found;
        return found;
      },
    },
  });
  for (const ticker of held) {
    const order = desk.db.run(
      "INSERT INTO orders (ticker, side, draft_json, draft_hash, approval_status, client_order_id, status, created_ts) " +
        "VALUES (?, 'buy', '{}', 'x', 'approved', ?, 'filled', ?)", ticker, `ord-${ticker}`, NOW.toISOString(),
    ).id;
    desk.db.run(
      "INSERT INTO trades (ticker, entry_order_id, opened_ts, entry_price, qty) VALUES (?, ?, ?, 100, 10)",
      ticker, order, NOW.toISOString(),
    );
  }
  /** Runs the job and returns the alerts queued so far. */
  const run = async () => {
    await earningsAlertJob(desk.context).run(NOW);
    return desk.tasks("alert_earnings");
  };
  return { ...desk, run };
}

test("one alert per report date inside the window, held positions only, never twice", async () => {
  const desk = earningsWorld({
    AAPL: [{ date: "2026-01-07", data: { reporting_time: "before market" } }],
    MSFT: [{ date: "2026-01-21", data: { reporting_time: "after market" } }], // outside the window
    NVDA: [{ date: "2026-01-07" }], // not held
  }, ["AAPL", "MSFT"]);
  await desk.run();
  const alerts = await desk.run();
  assert.deepEqual(alerts.map((a) => [a.chat, a.reason]), [
    ["AAPL", "Earnings in 2 trading days (2026-01-07 (before market))"],
  ]);
});

test("past and unreadable dates raise nothing, and a failing ticker does not stop the others", async () => {
  const desk = earningsWorld({
    AAPL: new Error("vendor down"),
    MSFT: [{ date: "2025-10-30" }, { date: "soon" }, {}, { date: "2026-01-06" }],
  }, ["AAPL", "MSFT"]);
  assert.deepEqual((await desk.run()).map((a) => a.reason), ["Earnings in 1 trading days (2026-01-06)"]);
});

test("disabled earnings alerts queue nothing", async () => {
  const desk = earningsWorld({ AAPL: [{ date: "2026-01-07" }] }, ["AAPL"]);
  desk.office.settings.alerts.earnings.enabled = false;
  assert.deepEqual(await desk.run(), []);
});

type Event = [name: string, country: string, importance: string | null, ts: string];

/** Runs the macro job twice on these events and returns its tasks. */
async function macroAlerts(events: Event[]) {
  const rows = events.map(([name, country, importance, ts]) => ({
    event_name: name, event_ts: ts, data_json: JSON.stringify({ country, importance }),
  }));
  const desk = jobWorld({ now: NOW, marketData: { econCalendar: async () => rows } });
  await macroAlertJob(desk.context).run(NOW);
  await macroAlertJob(desk.context).run(NOW);
  return desk.tasks("alert_calendar");
}

test("country, importance and keywords filter; the task is 30 minutes before the event", async () => {
  const ts = "2026-01-05T10:45:00+00:00";
  const alerts = await macroAlerts([
    ["CPI release", "united_states", "high", ts],
    ["GDP", "Euro Area", "high", ts],
    ["Fed Minor speech", "United States", "low", ts],
    ["Unrelated event", "United States", "high", ts],
  ]);
  assert.deepEqual(alerts.map((a) => [a.agent, a.chat, a.when_ts, a.reason]), [
    ["market_analyst", "Macro", "2026-01-05T10:15:00Z", "Macro event at 2026-01-05 10:45 UTC: CPI release"],
  ]);
});

test("without importance the keywords decide, as whole words", async () => {
  const ts = "2026-01-06T13:30:00Z";
  const alerts = await macroAlerts([
    ["CPI", "United States", null, ts], ["NFIB Business Optimism", "United States", null, ts],
  ]);
  assert.equal(alerts.length, 1);
  assert.ok(alerts[0]!.reason.includes("CPI") && !alerts[0]!.reason.includes("Optimism"));
});

test("figures published together wake the agent once, published ones never", async () => {
  const alerts = await macroAlerts([
    ["CPI", "United States", null, "2026-01-06T13:30:00Z"],
    ["Core CPI", "United States", null, "2026-01-06T13:30:00Z"],
    ["FOMC Statement", "United States", null, "2026-01-07T19:00:00Z"],
    ["CPI", "United States", null, "2026-01-02T13:30:00Z"],
  ]);
  assert.equal(alerts.length, 2);
  assert.ok(alerts[0]!.reason.includes("CPI, Core CPI"));
});

test("an unreadable calendar queues nothing and does not fail the job", async () => {
  const desk = jobWorld({
    now: NOW,
    marketData: {
      econCalendar: async () => {
        throw new Error("vendor down");
      },
    },
  });
  await macroAlertJob(desk.context).run(NOW);
  assert.deepEqual(desk.tasks("alert_calendar"), []);
});

test("earnings run once a day and the calendar once an hour, counted from the stored run", async () => {
  const { context } = jobWorld({ now: NOW, marketData: { econCalendar: async () => [] } });
  for (const [job, hours] of [[earningsAlertJob, 24], [macroAlertJob, 1]] as const) {
    assert.deepEqual(job(context).nextRun(NOW), NOW);
    await job(context).run(NOW);
    assert.deepEqual(job(context).nextRun(NOW), new Date(NOW.getTime() + hours * 3_600_000));
  }
});
