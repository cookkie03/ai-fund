/** Upcoming earnings and macro events turned into scheduled tasks. */
import { toIso } from "../../clock.ts";
import { officeSettingsSchema } from "../../config/office-settings.ts";
import { storedTime } from "../../data/price-window.ts";
import { dayStart } from "../../data/vendor-times.ts";
import { tradingDaysBetween } from "../../execution/risk-gate.ts";
import { logger } from "../../log.ts";
import { marketDay } from "../../scheduling/tasks.ts";
import { scheduledTaskData } from "../../storage/office/cycles.ts";
import { openTradeTickers } from "../../storage/office/orders.ts";
import type { DataRow } from "../../tools/market-data.ts";
import { latest } from "./bar-times.ts";
import { lastRun, recordRun, type Job, type JobContext } from "./job.ts";
import { queueAlert } from "./queue-alert.ts";

const log = logger("runtime.calendar-alerts");
const HOUR = 3_600_000;
// A week of events of every country, all of them: the filters below pick the few that matter.
const MAX_EVENTS = 10_000;
const IMPORTANCE: Record<string, number> = { low: 0, medium: 1, high: 2 };

/** A job that runs `check` once every `interval` milliseconds. */
function everyJob(context: JobContext, name: string, interval: number, check: (now: Date) => Promise<void>): Job {
  return {
    name,
    storesRuns: true,
    /** One interval after the last run. */
    nextRun(now) {
      const last = lastRun(context.db, name);
      return last ? latest(new Date(last.getTime() + interval), now) : now;
    },
    /** Records the run, then does the check. */
    async run(now) {
      recordRun(context.events, name, now);
      await check(now);
    },
  };
}

/** Queues one task for each report date of the ticker that falls inside the window and has none yet. */
async function checkEarnings(context: JobContext, ticker: string, now: Date): Promise<void> {
  const { db, office } = context;
  const windowDays = office.settings.alerts.earnings.window_days;
  const today = marketDay(now);
  for (const item of await office.marketData.earningsDates(ticker)) {
    const date = String(item.date ?? "").slice(0, 10);
    if (!date) continue;
    try {
      dayStart(date);
    } catch (error) {
      log.warning(`Earnings date of ${ticker} unreadable: ${date}`, error);
      continue;
    }
    const days = tradingDaysBetween(today, date);
    if (date < today || days > windowDays) continue;
    const known = scheduledTaskData(db, "alert_earnings", `%"earnings_date": "${date}"%`);
    if (known.some((data) => String(data.ticker).toUpperCase() === ticker)) continue;
    const reporting = String((item.data as DataRow | null)?.reporting_time ?? "").trim();
    queueAlert(context, {
      agent: "portfolio_manager",
      chat: ticker,
      whenTs: toIso(now),
      source: "alert_earnings",
      reason: `Earnings in ${days} trading days (${reporting ? `${date} (${reporting})` : date})`,
      data: { ticker, earnings_date: date, reporting_time: reporting, trading_days: days },
    });
  }
}

/**
 * One earnings alert per held position whose next report is within `alerts.earnings.window_days` trading
 * days, once per ticker and report date.
 */
export function earningsAlertJob(context: JobContext): Job {
  return everyJob(context, "alert_earnings", 24 * HOUR, async (now) => {
    if (!context.office.settings.alerts.earnings.enabled) return;
    for (const ticker of openTradeTickers(context.db)) {
      try {
        await checkEarnings(context, ticker, now);
      } catch (error) {
        log.warning(`Earnings alert failed for ${ticker}`, error);
      }
    }
  });
}

/** A country in one spelling: vendors write "United States" or "united_states". */
function country(name: unknown): string {
  return String(name ?? "").replaceAll("_", " ").trim().toLowerCase();
}

/** How important an event is; an unknown word counts as medium. */
function importanceRank(value: string): number {
  return IMPORTANCE[value] ?? 1;
}

/** The future events that match the settings, their names grouped by the time they are published. */
function wantedEvents(context: JobContext, events: DataRow[], now: Date): Map<string, string[]> {
  const settings = context.office.settings.alerts.calendar;
  const countries = new Set(settings.countries.split(",").filter((name) => name.trim()).map(country));
  const minimum = importanceRank(settings.importance_min.toLowerCase());
  const keywords = (settings.keywords || officeSettingsSchema.parse({}).alerts.calendar.keywords)
    .split(",")
    .map((word) => word.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .filter(Boolean);
  const wanted = keywords.length ? new RegExp(`\\b(${keywords.join("|")})\\b`, "i") : null;
  const byTime = new Map<string, string[]>();
  for (const event of events) {
    const details = JSON.parse(String(event.data_json || "{}"));
    // A vendor that does not rate its events gives no importance: the keywords decide.
    const importance = String(details.importance ?? "").toLowerCase();
    if (countries.size && !countries.has(country(details.country))) continue;
    if (importance && importanceRank(importance) < minimum) continue;
    const name = String(event.event_name);
    if (wanted && !wanted.test(name)) continue;
    const time = storedTime(String(event.event_ts));
    if (!time) {
      log.warning(`Macro event ${name} has an unreadable time: ${String(event.event_ts)}`);
      continue;
    }
    if (time <= now) continue;
    const key = toIso(time);
    byTime.set(key, [...(byTime.get(key) ?? []), name]);
  }
  return byTime;
}

/**
 * Wakes the Market Analyst `alerts.calendar.lead_minutes` before an important macro event. Figures published
 * at the same time are one run.
 */
export function macroAlertJob(context: JobContext): Job {
  return everyJob(context, "alert_calendar", HOUR, async (now) => {
    const settings = context.office.settings.alerts.calendar;
    if (!settings.enabled) return;
    let events: DataRow[];
    try {
      events = await context.office.marketData.econCalendar(MAX_EVENTS);
    } catch (error) {
      log.warning("No macro calendar data available", error);
      return;
    }
    for (const [eventTs, names] of wantedEvents(context, events, now)) {
      if (scheduledTaskData(context.db, "alert_calendar", `%"event_ts": "${eventTs}"%`).length) continue;
      const time = new Date(eventTs);
      const when = latest(new Date(time.getTime() - settings.lead_minutes * 60_000), now);
      const published = time.toISOString().slice(0, 16).replace("T", " ");
      queueAlert(context, {
        agent: "market_analyst",
        chat: "Macro",
        whenTs: toIso(when),
        source: "alert_calendar",
        reason: `Macro event at ${published} UTC: ${names.join(", ")}`,
        data: { event_ts: eventTs, events: names },
      });
    }
  });
}
