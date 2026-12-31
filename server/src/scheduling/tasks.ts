/** Pure logic for scheduled tasks: calendar days, trading days, merging, backoff and the prompt text of a task. */
import { Decimal } from "../decimal.ts";
import { logger } from "../log.ts";

const log = logger("scheduling.tasks");
const SESSION_CLOSE_MINUTES = 16 * 60;
const NEW_YORK = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

// With recordTaskFailure's delays (1, 2, 4... minutes, at most 1 hour) this is about 2 hours of retries.
/** Attempts before a delivery is given up. */
export const MAX_DELIVERY_ATTEMPTS = 8;

/** Every task source, in the order of the Python enum. */
export const TASK_SOURCES = [
  "alert_price",
  "alert_calendar",
  "alert_earnings",
  "alert_market",
  "agent",
  "market_message",
  "manual",
  "fixed_base",
  "recovery",
  "trade_review",
] as const;

/** Source of a scheduled task; the stored value is the string. */
export type TaskSource = (typeof TASK_SOURCES)[number];

/** A calendar day as stored, `YYYY-MM-DD` (UTC). Text order is date order. */
export type Day = string;

/** A trading calendar: a function, or an object with `isTradingDay`. */
export type TradingCalendar = ((day: Day) => boolean) | { isTradingDay: (day: Day) => boolean };

/** An invocation scheduled for an agent. The fields are in camelCase: they are not stored as they are. */
export type ScheduledTask = {
  agent: string;
  chat: string;
  when: Date;
  source: TaskSource;
  reason: string;
  data: Record<string, unknown>;
  mergedFrom: readonly string[];
  taskId: string;
  attempts: number;
  nextAttemptNotBefore: Date | null;
};

const SOURCE_LABELS: Record<TaskSource, string> = {
  alert_price: "Price Alert",
  alert_calendar: "Calendar Alert",
  alert_earnings: "Earnings Alert",
  alert_market: "Market Shock Alert",
  agent: "Agent Scheduled Check",
  market_message: "Market Analyst Message",
  manual: "Manual Request",
  fixed_base: "Fixed Base Activation",
  recovery: "Recovery after interruption",
  trade_review: "Trade Review",
};

/** The calendar day of a UTC instant. */
export function dayOf(date: Date): Day {
  return date.toISOString().slice(0, 10);
}

/** The same day plus `count` calendar days. */
function addDays(day: Day, count: number): Day {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + count);
  return dayOf(date);
}

/** The instant of `day` at the time of day of `time` (UTC). */
function atDay(day: Day, time: Date): Date {
  return new Date(`${day}T${time.toISOString().slice(11)}`);
}

/** True when the market trades on that day. */
function isTradingDay(calendar: TradingCalendar, day: Day): boolean {
  return typeof calendar === "function" ? calendar(day) : calendar.isTradingDay(day);
}

/** The day `count` trading days after `start`. */
export function addTradingDays(start: Day, count: number, calendar: TradingCalendar): Day {
  let current = start;
  let added = 0;
  while (added < count) {
    current = addDays(current, 1);
    if (isTradingDay(calendar, current)) added += 1;
  }
  return current;
}

/** New York date and minutes after midnight at `now`. */
function newYorkClock(now: Date): { day: Day; minutes: number } {
  const parts = Object.fromEntries(NEW_YORK.formatToParts(now).map((part) => [part.type, part.value]));
  return {
    day: `${parts.year}-${parts.month}-${parts.day}`,
    minutes: Number(parts.hour) * 60 + Number(parts.minute),
  };
}

/** Today in New York: at 21:00 there the UTC date is already tomorrow. */
export function marketDay(now: Date): Day {
  return newYorkClock(now).day;
}

/**
 * Day of the session open now, or of the next one: Thursday at 17:00 in New York gives Friday.
 * The checks of a ticker count from here: they fall at 00:00 UTC, the evening before in New York, and a check
 * ends the buys not filled, so counting from today would never see the market open.
 */
export function nextSessionDay(now: Date, calendar: TradingCalendar): Day {
  const local = newYorkClock(now);
  if (isTradingDay(calendar, local.day) && local.minutes < SESSION_CLOSE_MINUTES) return local.day;
  return addTradingDays(local.day, 1, calendar);
}

/** Limits an agent-chosen date to between `minTradingDays` and `maxTradingDays` after `firstDay` (default: today). */
export function clampScheduleDate(
  requested: Date,
  now: Date,
  minTradingDays: number,
  maxTradingDays: number,
  calendar: TradingCalendar,
  firstDay: Day = dayOf(now),
): Date {
  const minDay = addTradingDays(firstDay, minTradingDays, calendar);
  const maxDay = addTradingDays(firstDay, maxTradingDays, calendar);
  const requestedDay = dayOf(requested);
  if (requestedDay < minDay) return atDay(minDay, requested);
  if (requestedDay > maxDay) return atDay(maxDay, requested);
  return requested;
}

/** Turns an external alert (price, calendar, earnings) into an immediate task. */
export function makeExternalAlertTask(
  alertType: string,
  ticker: string,
  reason: string,
  now: Date,
  data: Record<string, unknown> = {},
): ScheduledTask {
  return {
    agent: "portfolio_manager",
    chat: ticker.trim().toUpperCase(),
    when: now,
    source: sourceOf(alertType),
    reason: reason.trim(),
    data,
    mergedFrom: [],
    taskId: "",
    attempts: 0,
    nextAttemptNotBefore: null,
  };
}

/** The source of an alert: a word such as "price" or "earnings", or a source name; unknown means price. */
function sourceOf(alertType: string): TaskSource {
  const normalized = alertType.trim().toLowerCase();
  if (normalized.includes("price")) return "alert_price";
  if (normalized.includes("calendar")) return "alert_calendar";
  if (normalized.includes("earning")) return "alert_earnings";
  return isTaskSourceName(normalized) ? normalized : "alert_price";
}

/** Orders two texts by code point, as Python sorts strings. */
function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** True when the text is a known task source. */
function isTaskSourceName(name: string): name is TaskSource {
  return (TASK_SOURCES as readonly string[]).includes(name);
}

/**
 * Fuses queued tasks for the same agent and chat into one composite task: earliest `when`, reasons joined,
 * data kept under `items`. Tasks for other chats or agents are untouched. The order is deterministic.
 */
export function mergeTasks(tasks: readonly ScheduledTask[]): ScheduledTask[] {
  const groups: ScheduledTask[][] = [];
  for (const task of tasks) {
    const group = groups.find((known) => known[0]!.agent === task.agent && known[0]!.chat === task.chat);
    if (group) group.push(task);
    else groups.push([task]);
  }
  groups.sort((a, b) => compareText(a[0]!.agent, b[0]!.agent) || compareText(a[0]!.chat, b[0]!.chat));
  return groups.map((group) => {
    if (group.length === 1) return group[0]!;
    const earliest = group.reduce((best, task) => (task.when < best.when ? task : best));
    const ordered = [...group].sort(
      (a, b) => a.when.getTime() - b.when.getTime() || compareText(a.taskId, b.taskId),
    );
    const mergedIds: string[] = [];
    for (const task of ordered) {
      if (task.mergedFrom.length > 0) mergedIds.push(...task.mergedFrom);
      else if (task.taskId) mergedIds.push(task.taskId);
    }
    return {
      taskId: earliest.taskId || (mergedIds[0] ?? ""),
      agent: earliest.agent,
      chat: earliest.chat,
      when: earliest.when,
      source: earliest.source,
      reason: ordered
        .map((task) => task.reason)
        .filter((reason) => reason)
        .join(" | "),
      data: { items: ordered.map((task) => task.data).filter((data) => Object.keys(data).length > 0) },
      mergedFrom: mergedIds,
      // A failing group keeps slowing down.
      attempts: Math.max(...group.map((task) => task.attempts)),
      nextAttemptNotBefore: null,
    };
  });
}

/** One value of the data as the prompt shows it. */
function formatValue(value: unknown): string {
  if (value instanceof Decimal) return value.toString();
  if (Array.isArray(value)) return `${value.length} items`;
  if (value === null || value === undefined) return "None";
  if (typeof value === "boolean") return value ? "True" : "False";
  return String(value);
}

/** The data as sorted "- key: value" lines for a prompt. */
function formatData(data: Record<string, unknown>): string {
  const entries = Object.entries(data).sort(([a], [b]) => compareText(a, b));
  if (entries.length === 0) return "No additional data";
  return entries.map(([key, value]) => `- ${key}: ${formatValue(value)}`).join("\n");
}

/** The opening prompt of the Portfolio Manager for a task: deterministic English, same sections every time. */
export function translateTask(task: ScheduledTask): string {
  return (
    `Source: ${SOURCE_LABELS[task.source]}\n` +
    `Ticker: ${task.chat}\n` +
    `Reason: ${task.reason}\n` +
    `Data:\n${formatData(task.data)}`
  );
}

/** A failed delivery: one more attempt, with a backoff of 60 seconds doubling each time, at most one hour. */
export function recordTaskFailure(task: ScheduledTask, now: Date): ScheduledTask {
  const delaySeconds = Math.min(60 * 2 ** task.attempts, 3600);
  return {
    ...task,
    attempts: task.attempts + 1,
    nextAttemptNotBefore: new Date(now.getTime() + delaySeconds * 1000),
  };
}

/** The pre-market activation instant (UTC) on `day`; a malformed `HH:MM` falls back to 09:00. */
export function premarketAt(day: Day, premarketOpen: string): Date {
  let hour = 9;
  let minute = 0;
  const match = /^(\d{1,2}):(\d{1,2})$/.exec(premarketOpen);
  if (match && Number(match[1]) < 24 && Number(match[2]) < 60) {
    hour = Number(match[1]);
    minute = Number(match[2]);
  } else {
    log.warning(`Premarket open time unparseable, using 09:00: ${premarketOpen}`);
  }
  return new Date(Date.UTC(...splitDay(day), hour, minute));
}

/** Splits YYYY-MM-DD into year, month (0 to 11) and day. */
function splitDay(day: Day): [number, number, number] {
  const [year, month, date] = day.split("-").map(Number);
  return [year!, month! - 1, date!];
}
