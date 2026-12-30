/** Retention: old texts are dropped and old price bars are merged into longer ones (US 96-101). */
import { dec } from "../decimal.ts";
import { logger } from "../log.ts";
import type { OfficeDb } from "./office-db.ts";

const log = logger("storage.retention");

export type RetentionPolicy = {
  dailyYears: number; // daily bars older than this become weekly
  weeklyYears: number; // and older than this monthly
  hourlyDays: number; // hourly bars older than this become daily
  newsFullTextDays: number;
  llmContentDays: number;
};

export const DEFAULT_RETENTION_POLICY: RetentionPolicy = {
  dailyYears: 5,
  weeklyYears: 10,
  hourlyDays: 90,
  newsFullTextDays: 90,
  llmContentDays: 180,
};

/** How many rows each step touched. */
export type RetentionStats = {
  compacted_news: number;
  compacted_llm: number;
  compacted_tools: number;
  downsampled_hourly: number;
  downsampled_daily: number;
};

type BarRow = { id: number; symbol: string; ts: string; o: number; h: number; l: number; c: number; v: number };
type MergedBar = { symbol: string; day: string; o: number; h: number; l: number; c: number; v: number };

/** Applies the policy as of `today` and returns what it touched. */
export function runRetentionJob(db: OfficeDb, job: { today: Date; policy?: RetentionPolicy }): RetentionStats {
  const policy = job.policy ?? DEFAULT_RETENTION_POLICY;
  const today = job.today.toISOString().slice(0, 10);
  const stats = {
    compacted_news: compactNews(db, daysBefore(today, policy.newsFullTextDays)),
    compacted_llm: compactLlmCalls(db, daysBefore(today, policy.llmContentDays)),
    compacted_tools: compactToolCalls(db, daysBefore(today, policy.llmContentDays)),
    downsampled_hourly: downsampleHourly(db, today, policy),
    downsampled_daily: downsampleDaily(db, today, policy),
  };
  reclaimSpace(db);
  return stats;
}

/** Removes the full text of news published up to the cutoff day; returns how many. */
function compactNews(db: OfficeDb, cutoff: string): number {
  return db.run(
    "UPDATE news SET full_text = NULL WHERE SUBSTR(published_at, 1, 10) <= ? AND full_text IS NOT NULL", cutoff,
  ).changes;
}

/** Removes the prompts and answers of old model calls; returns how many. */
function compactLlmCalls(db: OfficeDb, cutoff: string): number {
  return db.run(
    "UPDATE llm_calls SET prompt_blob = NULL, response_blob = NULL " +
      "WHERE SUBSTR(ts, 1, 10) <= ? AND (prompt_blob IS NOT NULL OR response_blob IS NOT NULL)",
    cutoff,
  ).changes;
}

/** Empties the parameters and results of old tool calls; returns how many. */
function compactToolCalls(db: OfficeDb, cutoff: string): number {
  return db.run(
    "UPDATE tool_calls SET params_json = '{}', result_json = '{}', compacted = 1 " +
      "WHERE SUBSTR(ts, 1, 10) <= ? AND (compacted = 0 OR params_json != '{}' OR result_json != '{}')",
    cutoff,
  ).changes;
}

/** Replaces old hourly bars with one daily bar per day; returns how many hourly bars went. */
function downsampleHourly(db: OfficeDb, today: string, policy: RetentionPolicy): number {
  return db.transaction(() => {
    const rows = oldBars(db, "interval IN ('1h', '60m')", daysBefore(today, policy.hourlyDays));
    for (const bar of mergeBars(rows, (day) => day)) {
      // Same timestamp format as vendor daily bars, so a day is never stored twice.
      db.run(
        "INSERT INTO prices_ohlcv (symbol, ts, interval, o, h, l, c, v, source, fetched_at) " +
          "VALUES (?, ?, '1d', ?, ?, ?, ?, ?, 'downsampled', ?) ON CONFLICT(symbol, ts, interval) DO NOTHING",
        bar.symbol, `${bar.day}T00:00:00Z`, bar.o, bar.h, bar.l, bar.c, bar.v, today,
      );
    }
    deleteBars(db, rows);
    return rows.length;
  });
}

/** Replaces old daily bars with weekly and monthly ones; returns how many daily bars went. */
function downsampleDaily(db: OfficeDb, today: string, policy: RetentionPolicy): number {
  const old = yearsBefore(today, policy.dailyYears);
  // Only whole weeks, up to a Sunday: a weekly bar written from part of a week would be overwritten by the rest.
  const sunday = daysBefore(old, new Date(old).getUTCDay());
  const monthlyCutoff = yearsBefore(today, policy.weeklyYears);
  return db.transaction(() => {
    const rows = oldBars(db, "interval = '1d'", sunday);
    /** The date that groups a daily bar: its month when very old, its week otherwise. */
    const bucket = (day: string) => (day <= monthlyCutoff ? `${day.slice(0, 7)}-01` : mondayOf(day));
    for (const bar of mergeBars(rows, bucket)) {
      // "1mo", never "1m": that is one minute.
      db.run(
        "INSERT INTO prices_ohlcv (symbol, ts, interval, o, h, l, c, v, source, fetched_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'downsampled', ?) ON CONFLICT(symbol, ts, interval) DO UPDATE SET " +
          "o = excluded.o, h = excluded.h, l = excluded.l, c = excluded.c, v = excluded.v",
        bar.symbol, bar.day, bar.day <= monthlyCutoff ? "1mo" : "1w", bar.o, bar.h, bar.l, bar.c, bar.v, today,
      );
    }
    deleteBars(db, rows);
    return rows.length;
  });
}

/** The bars up to `lastDay` that match `condition`, oldest first within each symbol. */
function oldBars(db: OfficeDb, condition: string, lastDay: string): BarRow[] {
  return db.all<BarRow>(
    "SELECT id, symbol, ts, o, h, l, c, v FROM prices_ohlcv " +
      `WHERE ${condition} AND SUBSTR(ts, 1, 10) <= ? ORDER BY symbol, julianday(ts)`,
    lastDay,
  );
}

/** One bar per symbol and bucket: first open, highest high, lowest low, last close, total volume. */
function mergeBars(rows: BarRow[], bucketOf: (day: string) => string): MergedBar[] {
  const bars = new Map<string, MergedBar>();
  for (const { symbol, ts, o, h, l, c, v } of rows) {
    const day = bucketOf(ts.slice(0, 10));
    const key = `${symbol} ${day}`;
    const bar = bars.get(key);
    if (!bar) {
      bars.set(key, { symbol, day, o, h, l, c, v });
      continue;
    }
    bar.h = Math.max(bar.h, h);
    bar.l = Math.min(bar.l, l);
    bar.c = c;
    bar.v = dec(bar.v).plus(v).toNumber();
  }
  return [...bars.values()];
}

/** Deletes these price bars. */
function deleteBars(db: OfficeDb, rows: BarRow[]): void {
  for (const row of rows) db.run("DELETE FROM prices_ohlcv WHERE id = ?", row.id);
}

/** Gives free pages back and empties the WAL; a failure is logged and the job still counts. */
function reclaimSpace(db: OfficeDb): void {
  try {
    db.exec("PRAGMA incremental_vacuum");
  } catch (error) {
    log.warning("Incremental vacuum failed", error);
  }
  try {
    const result = db.checkpointWal();
    log.info(`WAL checkpoint result: ${JSON.stringify(result)}`);
    if (result.busy === 1) log.warning("WAL checkpoint busy: a reader blocked it, -wal file not truncated");
  } catch (error) {
    log.error("WAL checkpoint failed", error);
  }
}

/** The day that is this many days before `day`, as YYYY-MM-DD. */
function daysBefore(day: string, days: number): string {
  return new Date(Date.parse(day) - days * 86_400_000).toISOString().slice(0, 10);
}

/** The same month and day `years` earlier; 29 February becomes 28 February in a common year. */
function yearsBefore(day: string, years: number): string {
  const year = Number(day.slice(0, 4)) - years;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const rest = day.slice(5) === "02-29" && !leap ? "02-28" : day.slice(5);
  return `${year}-${rest}`;
}

/** The Monday of that day's week. */
function mondayOf(day: string): string {
  return daysBefore(day, (new Date(day).getUTCDay() + 6) % 7);
}
