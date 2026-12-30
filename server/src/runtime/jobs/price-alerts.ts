/** Price alerts on the held and watched tickers, checked at each bar close of `market.bar_timeframe`. */
import { averageTrueRange } from "../../analysis/indicators.ts";
import { toIso } from "../../clock.ts";
import { BAR_TIMEFRAMES } from "../../config/defaults.ts";
import { dec, Decimal } from "../../decimal.ts";
import { logger } from "../../log.ts";
import { openTradeTickers } from "../../storage/office/orders.ts";
import { listWatchlist } from "../../storage/office/tickers.ts";
import type { Bar } from "../../tools/market-data.ts";
import { barEnd, latest, nextBarClose, sessionBarCanClose } from "./bar-times.ts";
import { lastRun, recordRun, type Job, type JobContext } from "./job.ts";
import { queueAlert } from "./queue-alert.ts";

const log = logger("runtime.price-alerts");
const NAME = "alert_price";

/** Held positions, watched tickers and open trades; a source that cannot be read is logged and left out. */
async function followedTickers({ db, office }: JobContext): Promise<string[]> {
  const sources: [string, () => Promise<Iterable<string>> | Iterable<string>][] = [
    ["broker positions", async () => (await office.flow.broker.getPositions()).map((position) => position.symbol)],
    ["watchlist", () => listWatchlist(db).map((row) => row.ticker)],
    // Held positions from open trades: authoritative when the broker shows nothing.
    ["open trades", () => openTradeTickers(db)],
  ];
  const tickers = new Set<string>();
  for (const [name, read] of sources) {
    try {
      for (const symbol of await read()) tickers.add(symbol.toUpperCase().trim());
    } catch (error) {
      log.warning(`Could not read ${name} for price alerts`, error);
    }
  }
  tickers.delete("");
  return [...tickers].sort();
}

/** Stop, target and entry of the ticker's open trade; empty when there is none. */
function tradeLevels({ db }: JobContext, ticker: string): Decimal[] {
  const trade = db.get<{ entry_price: number | null; stop_price: number | null; target_price: number | null }>(
    "SELECT entry_price, stop_price, target_price FROM trades " +
      "WHERE UPPER(ticker) = UPPER(?) AND closed_ts IS NULL ORDER BY id DESC LIMIT 1",
    ticker,
  );
  return trade ? Object.values(trade).filter((level) => level !== null).map((level) => dec(level)) : [];
}

/** Entry price of the ticker's last proposal, when it is a buy the Portfolio Manager deferred. */
function deferredEntry({ db }: JobContext, ticker: string): Decimal | null {
  const last = db.get<{ status: string; proposed_entry: number | null }>(
    "SELECT status, proposed_entry FROM proposals WHERE UPPER(ticker) = UPPER(?) ORDER BY id DESC LIMIT 1", ticker,
  );
  return last?.status === "deferred" && last.proposed_entry !== null ? dec(last.proposed_entry) : null;
}

/** Writes a setting as the alert texts always did: 2 is "2.0", 1.5 is "1.5". */
function decimalText(value: number): string {
  return Number.isInteger(value) ? value.toFixed(1) : String(value);
}

/** Every alert condition the last closed bar satisfies, in words; `bars` are complete and in time order. */
function firedConditions(context: JobContext, ticker: string, bars: Bar[], atr: Decimal): string[] {
  const settings = context.office.settings.alerts.price;
  const prev = bars.at(-2)!;
  const cur = bars.at(-1)!;
  const close = dec(cur.c);
  const volume = dec(cur.v);
  const earlier = bars.filter((bar) => bar.ts.slice(0, 10) < cur.ts.slice(0, 10));
  const fired: string[] = [];

  // 1: move since the previous session's close >= k x ATR(14).
  const move = close.minus(dec((earlier.at(-1) ?? prev).c)).abs();
  if (move.gte(atr.times(settings.atr_k))) {
    fired.push(`move ${move.toFixed(2)} >= ${decimalText(settings.atr_k)}·ATR`);
  }

  // 2: volume >= m x the average of the bars at the same time of day in the last N sessions.
  const sameTime = bars.slice(0, -1)
    .filter((bar) => bar.ts.slice(11, 16) === cur.ts.slice(11, 16))
    .map((bar) => dec(bar.v))
    .slice(-settings.volume_sessions);
  if (sameTime.length) {
    const average = Decimal.sum(...sameTime).div(sameTime.length);
    if (volume.gte(average.times(settings.volume_multiplier))) {
      fired.push(`volume ${volume.toFixed(0)} >= ${decimalText(settings.volume_multiplier)}×avg`);
    }
  }

  // 3: price within d x ATR of the stop, the target, the entry, or the entry of a deferred buy.
  const reach = atr.times(settings.level_distance_d);
  /** Whether the close is within reach of a price level. */
  const near = (level: Decimal): boolean => close.minus(level).abs().lte(reach);
  const levels = tradeLevels(context, ticker);
  const distance = decimalText(settings.level_distance_d);
  if (levels.some(near)) fired.push(`price ${close.toFixed(2)} within ${distance}·ATR of a thesis level`);
  const entry = levels.length ? null : deferredEntry(context, ticker);
  if (entry && near(entry)) {
    fired.push(`price ${close.toFixed(2)} near ${entry.toFixed(2)}, the entry of the buy you deferred`);
  }

  // 4: opening gap >= g x ATR.
  const gap = dec(cur.o).minus(dec(prev.c)).abs();
  if (gap.gte(atr.times(settings.gap_g))) fired.push(`gap ${gap.toFixed(2)} >= ${decimalText(settings.gap_g)}·ATR`);
  return fired;
}

/** Whether a price alert of the ticker was already queued inside the cooldown; read from the DB. */
function inCooldown({ db, office }: JobContext, ticker: string, now: Date): boolean {
  const since = new Date(now.getTime() - office.settings.alerts.price.cooldown_hours * 3_600_000);
  return db.get(
    "SELECT id FROM scheduled_tasks WHERE UPPER(chat) = UPPER(?) AND source = ? AND when_ts >= ? AND when_ts <= ? LIMIT 1",
    ticker, NAME, toIso(since), toIso(now),
  ) !== undefined;
}

/** Reads the ticker's closed bars and queues one alert that lists every satisfied condition. */
async function checkTicker(context: JobContext, ticker: string, now: Date): Promise<void> {
  const { schedule, market } = context.office.settings;
  const interval = market.bar_timeframe;
  // The cached bars can be from before this close: ask the vendor for the bar that has just closed.
  const data = await context.cache.get("prices_ohlcv", ticker, { interval, force: true });
  if (data.stale) {
    log.warning(`Price alert of ${ticker} skipped: its ${interval} bars could not be refreshed`);
    return;
  }
  const bars = (data.rows as Bar[]).slice(-300)
    .filter((bar) => barEnd(bar.ts, schedule, BAR_TIMEFRAMES[interval]) <= now);
  const close = bars.length < 2 ? null : dec(bars.at(-1)!.c);
  if (!close || close.lte(0)) return;
  const atr = averageTrueRange(
    bars.map((bar) => dec(bar.h)), bars.map((bar) => dec(bar.l)), bars.map((bar) => dec(bar.c)), 14,
  ).at(-1);
  if (!atr || atr.lte(0)) return;

  const fired = firedConditions(context, ticker, bars, atr);
  if (!fired.length || inCooldown(context, ticker, now)) return;
  queueAlert(context, {
    agent: "portfolio_manager",
    chat: ticker,
    whenTs: toIso(now),
    source: NAME,
    reason: `Price alert on ${ticker}: ${fired.join("; ")}`,
    data: { ticker, conditions: fired, price: close.toNumber(), atr: atr.toNumber() },
  });
}

/** The job of the price alerts: during market hours, at each bar close. */
export function priceAlertJob(context: JobContext): Job {
  return {
    name: NAME,
    storesRuns: true,
    /** The first bar close after the last run. */
    nextRun(now) {
      const last = lastRun(context.db, NAME);
      if (!last) return now;
      const { schedule, market } = context.office.settings;
      return latest(nextBarClose(last, schedule, BAR_TIMEFRAMES[market.bar_timeframe]), now);
    },
    /** Checks every followed ticker; one that fails does not stop the others. */
    async run(now) {
      recordRun(context.events, NAME, now);
      const { alerts, schedule } = context.office.settings;
      if (!alerts.price.enabled || !sessionBarCanClose(now, schedule)) return;
      for (const ticker of await followedTickers(context)) {
        try {
          await checkTicker(context, ticker, now);
        } catch (error) {
          log.error(`Price alert failed for ${ticker}`, error);
        }
      }
    },
  };
}
