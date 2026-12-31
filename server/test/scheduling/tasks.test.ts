import assert from "node:assert/strict";
import { test } from "node:test";
import { dec } from "../../src/decimal.ts";
import {
  TASK_SOURCES,
  type ScheduledTask,
  type TaskSource,
  clampScheduleDate,
  makeExternalAlertTask,
  marketDay,
  mergeTasks,
  nextSessionDay,
  premarketAt,
  recordTaskFailure,
  translateTask,
} from "../../src/scheduling/tasks.ts";

/** True from Monday to Friday. */
const weekdays = (day: string) => new Date(`${day}T00:00:00Z`).getUTCDay() % 6 !== 0;

/** A test scheduled task. */
function task(overrides: Partial<ScheduledTask> & { taskId: string; chat: string }): ScheduledTask {
  return {
    agent: "portfolio_manager",
    when: new Date("2026-11-18T10:00:00Z"),
    source: "manual",
    reason: "",
    data: {},
    mergedFrom: [],
    attempts: 0,
    nextAttemptNotBefore: null,
    ...overrides,
  };
}

test("clamp keeps a date already inside the trading-day window", () => {
  const now = new Date("2026-11-18T10:00:00Z");
  const requested = new Date("2026-11-20T14:00:00Z");
  assert.equal(clampScheduleDate(requested, now, 1, 5, weekdays), requested);
});

test("clamp moves a date below the minimum to the minimum day, keeping the time", () => {
  const now = new Date("2026-11-18T10:00:00Z");
  const clamped = clampScheduleDate(new Date("2026-11-18T12:00:00Z"), now, 1, 5, weekdays);
  assert.equal(clamped.toISOString(), "2026-11-19T12:00:00.000Z");
});

test("clamp moves a date above the maximum to the fifth trading day after today", () => {
  const now = new Date("2026-11-18T10:00:00Z");
  const clamped = clampScheduleDate(new Date("2026-12-18T10:00:00Z"), now, 1, 5, weekdays);
  assert.equal(clamped.toISOString(), "2026-11-25T10:00:00.000Z");
});

test("clamp accepts a calendar object and a first day other than today", () => {
  const calendar = { isTradingDay: weekdays };
  const now = new Date("2026-11-18T10:00:00Z");
  const clamped = clampScheduleDate(new Date("2026-12-18T10:00:00Z"), now, 1, 2, calendar, "2026-11-20");
  assert.equal(clamped.toISOString(), "2026-11-24T10:00:00.000Z");
});

test("market day is the New York date: at 21:00 UTC the UTC date is already tomorrow", () => {
  assert.equal(marketDay(new Date("2026-11-18T21:00:00Z")), "2026-11-18");
  assert.equal(marketDay(new Date("2026-11-19T03:00:00Z")), "2026-11-18");
});

test("next session: the same day before the close, the next trading day after it", () => {
  const cases: [string, string][] = [
    ["2026-11-18T16:30:00Z", "2026-11-18"],
    ["2026-11-18T21:00:00Z", "2026-11-19"],
    ["2026-11-20T23:59:00Z", "2026-11-23"],
    ["2026-11-21T03:00:00Z", "2026-11-23"],
    ["2026-11-26T12:00:00Z", "2026-11-26"],
  ];
  for (const [now, expected] of cases) {
    assert.equal(nextSessionDay(new Date(now), weekdays), expected, now);
  }
});

test("merge fuses the tasks of one agent and chat, and keeps the earliest time", () => {
  const first = task({
    taskId: "t1",
    chat: "AAPL",
    when: new Date("2026-11-18T14:00:00Z"),
    source: "alert_price",
    reason: "Price dropped 5%",
    data: { price: dec("140.5") },
  });
  const second = task({
    taskId: "t2",
    chat: "AAPL",
    when: new Date("2026-11-18T10:00:00Z"),
    source: "alert_earnings",
    reason: "Earnings release",
    data: { eps: dec("1.25") },
  });
  const [merged] = mergeTasks([first, second]);
  assert.ok(merged);
  assert.equal(merged.chat, "AAPL");
  assert.equal(merged.when.toISOString(), "2026-11-18T10:00:00.000Z");
  assert.deepEqual(merged.mergedFrom, ["t2", "t1"]);
  assert.equal(merged.reason, "Earnings release | Price dropped 5%");
  assert.equal((merged.data.items as unknown[]).length, 2);
});

test("merge keeps tasks of different chats apart", () => {
  const when = new Date("2026-11-18T10:00:00Z");
  const merged = mergeTasks([
    task({ taskId: "t1", chat: "AAPL", when, reason: "Check AAPL" }),
    task({ taskId: "t2", chat: "MSFT", when, reason: "Check MSFT" }),
  ]);
  assert.deepEqual(merged.map((item) => item.chat), ["AAPL", "MSFT"]);
});

test("merge is deterministic and orders the groups by agent, then chat", () => {
  const when = new Date("2026-11-18T10:00:00Z");
  const tasks = ["NVDA", "AAPL", "GOOGL", "AAPL", "MSFT"].map((chat, index) =>
    task({ taskId: `t${index}`, chat, when, reason: `r${index}` }),
  );
  const once = mergeTasks(tasks);
  assert.deepEqual(mergeTasks(tasks), once);
  assert.deepEqual(once.map((item) => item.chat), ["AAPL", "GOOGL", "MSFT", "NVDA"]);
});

test("the prompt has the same four sections for every source", () => {
  for (const source of TASK_SOURCES) {
    const prompt = translateTask(task({ taskId: "t", chat: "AAPL", source, reason: "Reason", data: { detail: "v" } }));
    assert.match(prompt, /^Source: .+\nTicker: AAPL\nReason: Reason\nData:\n- detail: v$/);
  }
});

test("the prompt shows lists as a count and missing data as None", () => {
  const prompt = translateTask(
    task({ taskId: "t", chat: "AAPL", source: "alert_price", reason: "Below MA200", data: { items: [1, 2], flag: false, none: null } }),
  );
  assert.equal(
    prompt,
    "Source: Price Alert\nTicker: AAPL\nReason: Below MA200\nData:\n- flag: False\n- items: 2 items\n- none: None",
  );
  assert.match(translateTask(task({ taskId: "t", chat: "A" })), /No additional data$/);
});

test("a failed delivery waits 60 seconds, then doubles, at most one hour", () => {
  const now = new Date("2026-11-18T12:00:00Z");
  const cases: [number, number][] = [
    [0, 60],
    [1, 120],
    [6, 3600],
    [10, 3600],
  ];
  for (const [attempts, seconds] of cases) {
    const failed = recordTaskFailure(task({ taskId: "t", chat: "A", attempts }), now);
    assert.equal(failed.attempts, attempts + 1);
    assert.equal(failed.nextAttemptNotBefore?.getTime(), now.getTime() + seconds * 1000);
  }
});

test("external alerts become immediate portfolio manager tasks", () => {
  const now = new Date("2026-11-18T14:00:00Z");
  const cases: [string, TaskSource][] = [
    ["price", "alert_price"],
    ["calendar", "alert_calendar"],
    ["earnings", "alert_earnings"],
    ["alert_market", "alert_market"],
    ["something else", "alert_price"],
  ];
  for (const [alertType, source] of cases) {
    const alert = makeExternalAlertTask(alertType, " aapl ", " Breakout ", now);
    assert.equal(alert.source, source, alertType);
    assert.equal(alert.agent, "portfolio_manager");
    assert.equal(alert.chat, "AAPL");
    assert.equal(alert.reason, "Breakout");
    assert.equal(alert.when.getTime(), now.getTime());
  }
});

test("premarket time reads HH:MM and falls back to 09:00 on a malformed value", () => {
  assert.equal(premarketAt("2026-03-02", "08:45").toISOString(), "2026-03-02T08:45:00.000Z");
  assert.equal(premarketAt("2026-03-02", "9:05").toISOString(), "2026-03-02T09:05:00.000Z");
  assert.equal(premarketAt("2026-03-02", "soon").toISOString(), "2026-03-02T09:00:00.000Z");
  assert.equal(premarketAt("2026-03-02", "25:00").toISOString(), "2026-03-02T09:00:00.000Z");
});
