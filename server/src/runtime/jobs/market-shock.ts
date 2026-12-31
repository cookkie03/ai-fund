/** Wakes the Market Analyst when the whole market moves sharply from the previous close. */
import { toIso } from "../../clock.ts";
import { storedTime } from "../../data/price-window.ts";
import { wallClock } from "../../data/vendor-times.ts";
import { dec, type Decimal } from "../../decimal.ts";
import { errorText, logger } from "../../log.ts";
import { scheduledTaskData } from "../../storage/office/cycles.ts";
import { addInbox, hasInboxError } from "../../storage/office/versions.ts";
import type { Bar } from "../../tools/market-data.ts";
import { latest, nextBarClose, sessionBarCanClose } from "./bar-times.ts";
import { lastRun, recordRun, type Job, type JobContext } from "./job.ts";
import { queueAlert } from "./queue-alert.ts";

const log = logger("runtime.market-shock");
const NAME = "alert_market";
const HOUR = 3_600_000;
// The last hourly bar must have started this recently: one hour, plus the delay of a free vendor.
const MAX_PRICE_AGE = 1.5 * HOUR;

/** Change from the previous close (0.02 = +2%); throws when a price is missing or old. */
async function moveOf(context: JobContext, fund: string, today: string, now: Date): Promise<Decimal> {
  const hourly = await context.cache.get("prices_ohlcv", fund, { interval: "1h", force: true });
  if (hourly.stale) throw new Error(`prices not refreshed: ${errorText(hourly.error)}`);
  const bars = hourly.rows as Bar[];
  const current = bars.at(-1);
  const started = current && storedTime(current.ts);
  if (!current || !started || now.getTime() - started.getTime() > MAX_PRICE_AGE) throw new Error("no recent price");
  const last = bars.filter((bar) => bar.ts.slice(0, 10) < today).at(-1);
  if (!last) throw new Error("no previous session");
  const daily = await context.cache.get("prices_ohlcv", fund, { interval: "1d" });
  if (daily.stale) throw new Error(`previous close not refreshed: ${errorText(daily.error)}`);
  // Yahoo sometimes skips a day: the last hourly bar of that session ends close to the official close.
  const official = (daily.rows as Bar[]).findLast((bar) => bar.ts.slice(0, 10) === last.ts.slice(0, 10));
  return dec(current.c).div(dec((official ?? last).c)).minus(1);
}

/** Highest level that woke the agent today for this fund, read from the DB: a restart does not reset it. */
function alertedLevel({ db }: JobContext, fund: string, today: string): number {
  const levels = scheduledTaskData(db, NAME, `%"day": "${today}"%`)
    .filter((alert) => alert.fund === fund)
    .map((alert) => Number(alert.level));
  return Math.max(0, ...levels);
}

/** A signed percentage, for example 0.0213 with one digit is "+2.1%". */
function percent(move: Decimal, digits: number): string {
  return `${move.isNegative() ? "" : "+"}${move.times(100).toFixed(digits)}%`;
}

/** Says in the inbox, once a day per fund, that a shock would go unnoticed. */
async function reportUnchecked({ db, office }: JobContext, fund: string, today: string, error: unknown): Promise<void> {
  log.warning(`Market shock check of ${fund} not possible: ${errorText(error)}`);
  try {
    // Holiday or early close: there is no price to expect.
    if (!(await office.flow.broker.isMarketOpen())) return;
  } catch (clockError) {
    log.error("Broker clock unreadable: the missing price is reported anyway", clockError);
  }
  const title = `Market shock check of ${fund} not possible on ${today}`;
  if (!hasInboxError(db, title)) addInbox(db, { kind: "error", text: `${title}: ${errorText(error)}` });
}

/** Compares one fund with its previous close and wakes the Market Analyst when a new level is reached. */
async function checkFund(context: JobContext, fund: string, threshold: number, now: Date): Promise<void> {
  const today = wallClock(now, context.office.settings.schedule.timezone).day;
  let move: Decimal;
  try {
    move = await moveOf(context, fund, today, now);
  } catch (error) {
    await reportUnchecked(context, fund, today, error);
    return;
  }
  const level = Math.min(move.abs().dividedToIntegerBy(threshold).toNumber(), 2); // 2, twice the threshold, wakes the agent again
  if (level <= alertedLevel(context, fund, today)) return;
  queueAlert(context, {
    agent: "market_analyst",
    chat: "Macro",
    whenTs: toIso(now),
    source: NAME,
    reason: `Market shock: ${fund} ${percent(move, 1)} from the previous close`,
    data: { fund, day: today, move: percent(move, 2), level },
  });
}

/** The job of the market shock alert: every hour of the session. */
export function marketShockJob(context: JobContext): Job {
  return {
    name: NAME,
    storesRuns: true,
    /** The first hourly bar close after the last run. */
    nextRun(now) {
      const last = lastRun(context.db, NAME);
      return last ? latest(nextBarClose(last, context.office.settings.schedule, HOUR), now) : now;
    },
    /** Checks each fund; one that fails does not stop the other. */
    async run(now) {
      recordRun(context.events, NAME, now);
      const { schedule, alerts } = context.office.settings;
      if (!alerts.market_shock.enabled || !sessionBarCanClose(now, schedule)) return;
      for (const [fund, threshold] of Object.entries(alerts.market_shock.thresholds)) {
        try {
          await checkFund(context, fund, threshold, now);
        } catch (error) {
          log.error(`Market shock alert failed for ${fund}`, error);
        }
      }
    },
  };
}
