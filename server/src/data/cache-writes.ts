/** Writing into the office database: the data cache tables and the data package's entries of `system_state`. */
import { isDeepStrictEqual } from "node:util";
import { errorText, logger } from "../log.ts";
import type { Database, Row } from "../storage/database.ts";
import type { OfficeDb } from "../storage/office-db.ts";
import { insertCalendarEvent, insertNews } from "../storage/office/news.ts";
import { DATES_ONLY_SOURCES, releaseDay } from "./economic-calendar.ts";

const log = logger("data.cache");

export type CacheKind =
  | "prices_ohlcv" | "fundamentals" | "ratios" | "earnings" | "ratings" | "insider" | "news"
  | "macro_series" | "econ_calendar" | "sector_performance" | "securities";

/** One record of a vendor answer; which keys it has depends on the kind. */
export type Item = Record<string, any>;

/** Adds the tables and columns the cache needs and older databases lack; returns what it added. */
export function ensureSchema(db: Database): string[] {
  db.exec("CREATE TABLE IF NOT EXISTS system_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_ts TEXT NOT NULL)");
  const added: string[] = [];
  /** Adds a column to a table when it is missing, and notes that it did. */
  const add = (table: string, column: string, type: string) => {
    if (db.all(`PRAGMA table_info(${table})`).some((info) => info.name === column)) return;
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    added.push(`${table}: added missing '${column}' column`);
  };
  add("prices_ohlcv", "stale", "INTEGER NOT NULL DEFAULT 0");
  add("securities", "source", "TEXT NOT NULL DEFAULT ''");
  add("securities", "fetched_at", "TEXT NOT NULL DEFAULT ''");
  add("securities", "stale", "INTEGER NOT NULL DEFAULT 0");
  return added;
}

/** A JSON value of `system_state`; `null` when it is absent, or unreadable (logged: it is rebuilt). */
export function readState<T>(db: Database, key: string): T | null {
  const row = db.get<{ value: string }>("SELECT value FROM system_state WHERE key = ?", key);
  if (!row) return null;
  try {
    return JSON.parse(row.value) as T;
  } catch (error) {
    log.warning(`system_state ${key} is unreadable, starting over: ${errorText(error)}`);
    return null;
  }
}

/** Saves a JSON value in `system_state`. */
export function writeState(db: Database, key: string, value: unknown, updatedTs: string): void {
  db.run(
    "INSERT INTO system_state (key, value, updated_ts) VALUES (?, ?, ?) " +
      "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_ts = excluded.updated_ts",
    key, JSON.stringify(value), updatedTs,
  );
}

// Column that identifies the item (ticker, series, event...) in the tables where it is not `symbol`.
const KEY_COLUMN: Partial<Record<CacheKind, string>> = {
  macro_series: "series_id",
  econ_calendar: "event_id",
  sector_performance: "sector",
};

/** SQL filter (and its parameters) of the rows that belong to one kind and key. */
export function where(kind: CacheKind, key: string | null, interval?: string): [string, string[]] {
  if (key === null) return ["", []];
  // News written by the ingestion job lists its tickers in tickers_json.
  if (kind === "news") return ["WHERE (symbol = ? OR tickers_json LIKE ?)", [key, `%"${key}"%`]];
  const column = KEY_COLUMN[kind] ?? "symbol";
  if (interval !== undefined) return [`WHERE ${column} = ? AND interval = ?`, [key, interval]];
  return [`WHERE ${column} = ?`, [key]];
}

/** Marks the rows of a kind and key as old: their refresh failed. */
export function markStale(db: Database, kind: CacheKind, key: string | null, interval?: string): void {
  const [filter, params] = where(kind, key, interval);
  db.run(`UPDATE ${kind} SET stale = 1 ${filter}`, ...params);
}

/** Inserts the bars of one symbol and size, updating the ones already stored; `replace` drops the history first. */
export function storePrices(db: Database, bars: Item[], replace: boolean, nowIso: string): void {
  const { symbol, interval } = bars[0]!;
  db.transaction(() => {
    if (replace) db.run("DELETE FROM prices_ohlcv WHERE symbol = ? AND interval = ?", symbol, interval);
    db.run("UPDATE prices_ohlcv SET stale = 0 WHERE symbol = ? AND interval = ?", symbol, interval);
    for (const bar of bars) {
      db.run(
        "INSERT INTO prices_ohlcv (symbol, ts, interval, o, h, l, c, v, source, fetched_at, stale) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0) ON CONFLICT(symbol, ts, interval) DO UPDATE SET " +
          "o = excluded.o, h = excluded.h, l = excluded.l, c = excluded.c, v = excluded.v, " +
          "source = excluded.source, fetched_at = excluded.fetched_at, stale = 0",
        bar.symbol, bar.ts, bar.interval, bar.o, bar.h, bar.l, bar.c, bar.v, bar.source, nowIso,
      );
    }
  });
}

/** The day (YYYY-MM-DD) of an item. */
const dayOfItem = (item: Item) => String(item.date || item.ts).slice(0, 10);

/** Copies a vendor event to `calendar_events`, read by the cockpit calendar and the agents' calendar tools. */
function storeCalendarEvent(db: OfficeDb, item: Item, nowIso: string): void {
  if (!("title" in item)) return;
  const importance = String(item.importance).toLowerCase();
  insertCalendarEvent(db, {
    kind: item.kind,
    ts: String(item.ts),
    title: item.title,
    country: item.country,
    ticker: item.ticker || "", // not NULL: SQLite never sees two NULLs as the same event
    importance: importance === "low" || importance === "medium" || importance === "high" ? importance : null,
    actual: item.actual,
    forecast: item.forecast,
    previous: item.previous,
    source: item.source,
    fetchedAt: nowIso,
  });
}

/**
 * Forgets upcoming report dates the vendor no longer gives: the company moved them.
 * Only when the answer names an upcoming date: no answer at all never erases the date we know.
 */
function dropMovedEarnings(db: Database, symbol: string, days: string[], today: string): void {
  if (!days.some((day) => day >= today)) return;
  const marks = days.map(() => "?").join(",");
  db.run(`DELETE FROM earnings WHERE symbol = ? AND date >= ? AND date NOT IN (${marks})`, symbol, today, ...days);
  db.run(
    "DELETE FROM calendar_events WHERE kind = 'earnings' AND ticker = ? " +
      `AND SUBSTR(ts, 1, 10) >= ? AND SUBSTR(ts, 1, 10) NOT IN (${marks})`,
    symbol.toUpperCase(), today, ...days,
  );
}

/**
 * Forgets upcoming official dates that this answer replaces: the same source moved the release to another
 * day, or another vendor now describes it in full.
 */
function dropReplacedReleases(db: Database, items: Item[], nowIso: string): void {
  /** A key for one release (title, country, day of `ts`); null when the title is not a known release. */
  const release = (title: string, country: string | null, ts: string) => releaseDay(title, country, ts.slice(0, 10));
  const titles = new Set(items.map((item) => `${item.source}|${item.title}`));
  const described = new Set(items
    .filter((item) => !DATES_ONLY_SOURCES.includes(item.source))
    .map((item) => release(item.title, item.country, String(item.ts))));
  described.delete(null);
  const marks = DATES_ONLY_SOURCES.map(() => "?").join(",");
  const upcoming = db.all<Row>(
    `SELECT id, title, country, ts, source FROM calendar_events WHERE kind = 'macro' AND ts >= ? AND source IN (${marks})`,
    nowIso, ...DATES_ONLY_SOURCES,
  );
  for (const row of upcoming) {
    const replaced = described.has(release(row.title, row.country, row.ts)) || titles.has(`${row.source}|${row.title}`);
    if (!replaced) continue;
    db.run("DELETE FROM calendar_events WHERE id = ?", row.id);
    db.run("DELETE FROM econ_calendar WHERE event_name = ? AND event_ts = ? AND source = ?", row.title, row.ts, row.source);
  }
}

/** Fundamentals, ratios and ratings: one JSON document per fetch. */
function upsertDocument(db: Database, kind: CacheKind, symbol: string, answer: Item, nowIso: string): void {
  const source: string = answer.source ?? "provider";
  const data: unknown = answer.data ?? answer;
  const dataJson = JSON.stringify(data);
  if (kind === "fundamentals") {
    // Statements change four times a year: the same answer is the same row, seen again now.
    const last = db.get<{ id: number; source: string; data_json: string }>(
      "SELECT id, source, data_json FROM fundamentals WHERE symbol = ? ORDER BY id DESC LIMIT 1", symbol,
    );
    if (last && last.source === source && sameJson(last.data_json, dataJson)) {
      db.run("UPDATE fundamentals SET fetched_at = ? WHERE id = ?", nowIso, last.id);
      return;
    }
  }
  db.run(
    `INSERT INTO ${kind} (symbol, source, fetched_at, stale, data_json) VALUES (?, ?, ?, 0, ?) ` +
      "ON CONFLICT(symbol, source, fetched_at) DO UPDATE SET data_json = excluded.data_json, stale = 0",
    symbol, source, nowIso, dataJson,
  );
}

/** Same content, however it was written (older rows have spaces and another key order). */
function sameJson(stored: string, fresh: string): boolean {
  try {
    return isDeepStrictEqual(JSON.parse(stored), JSON.parse(fresh));
  } catch (error) {
    log.warning(`Stored statements unreadable, writing them again: ${errorText(error)}`);
    return false;
  }
}

/** Saves a company's earnings dates and drops the ones that moved. */
function upsertEarnings(db: OfficeDb, symbol: string, items: Item[], nowIso: string): void {
  for (const item of items) {
    db.run(
      "INSERT INTO earnings (symbol, date, source, fetched_at, stale, data_json) VALUES (?, ?, ?, ?, 0, ?) " +
        "ON CONFLICT(symbol, date, source) DO UPDATE SET fetched_at = excluded.fetched_at, stale = 0, " +
        "data_json = excluded.data_json",
      symbol, dayOfItem(item), item.source ?? "provider", nowIso, JSON.stringify(item),
    );
    storeCalendarEvent(db, item, nowIso);
  }
  dropMovedEarnings(db, symbol, items.map(dayOfItem), nowIso.slice(0, 10));
}

/**
 * The stored trades of a filing are replaced by the ones just read from it: the unique key holds the whole
 * JSON, so the same trade written in another way would otherwise be stored twice.
 */
function upsertInsider(db: Database, symbol: string, items: Item[], nowIso: string): void {
  for (const filing of new Set(items.map((item) => item.filing_url).filter(Boolean))) {
    db.run(
      "DELETE FROM insider WHERE symbol = ? AND CASE WHEN json_valid(data_json) " +
        "THEN json_extract(data_json, '$.filing_url') END = ?",
      symbol, filing,
    );
  }
  for (const item of items) {
    const day = String(item.transaction_date ?? item.date ?? nowIso).slice(0, 10);
    db.run(
      "INSERT INTO insider (symbol, transaction_date, source, fetched_at, stale, data_json) VALUES (?, ?, ?, ?, 0, ?) " +
        "ON CONFLICT(symbol, transaction_date, source, data_json) DO UPDATE SET fetched_at = excluded.fetched_at, stale = 0",
      symbol, day, item.source ?? "provider", nowIso, JSON.stringify(item),
    );
  }
}

/** Same path as the news ingestion job: one row per article address. */
function upsertNews(db: OfficeDb, symbol: string, items: Item[], nowIso: string): void {
  for (const item of items) {
    insertNews(db, {
      headline: item.headline,
      summary: item.summary || null,
      fullText: item.full_text || null,
      url: item.url,
      sourceId: null,
      source: item.source ?? "provider",
      provider: "cache",
      publishedTs: String(item.published_at ?? nowIso),
      tickers: [...new Set([...(item.symbols ?? []), symbol].filter(Boolean).map(String))].sort(),
      fetchedTs: nowIso,
    });
  }
}

/** Saves macro values; after a full basket, marks the series that did not answer as old. */
function upsertMacro(db: Database, key: string | null, items: Item[], nowIso: string): void {
  if (key === null) {
    // The basket goes on when one vendor is down (e.g. FX): the series that did not answer are old.
    const answered = new Set(items.map((item) => item.series_id));
    for (const stored of db.all<{ series_id: string }>("SELECT DISTINCT series_id FROM macro_series")) {
      if (!answered.has(stored.series_id)) db.run("UPDATE macro_series SET stale = 1 WHERE series_id = ?", stored.series_id);
    }
  }
  for (const item of items) {
    db.run(
      "INSERT INTO macro_series (series_id, ts, value, source, fetched_at, stale) VALUES (?, ?, ?, ?, ?, 0) " +
        "ON CONFLICT(series_id, ts) DO UPDATE SET value = excluded.value, source = excluded.source, " +
        "fetched_at = excluded.fetched_at, stale = 0",
      item.series_id ?? key, String(item.ts ?? item.date ?? nowIso.slice(0, 10)), Number(item.value),
      item.source ?? "provider", nowIso,
    );
  }
}

/** Saves economic calendar events and drops releases that were moved. */
function upsertEconCalendar(db: OfficeDb, items: Item[], nowIso: string): void {
  dropReplacedReleases(db, items, nowIso); // what is still valid is stored again below
  for (const item of items) {
    // The country is part of the identity: "GDP" can come out in two countries at once.
    const eventId = `${item.title}_${item.country || ""}_${item.ts}`;
    db.run(
      "INSERT INTO econ_calendar (event_id, event_name, event_ts, impact, source, fetched_at, stale, data_json) " +
        "VALUES (?, ?, ?, ?, ?, ?, 0, ?) ON CONFLICT(event_id, source) DO UPDATE SET " +
        "event_name = excluded.event_name, event_ts = excluded.event_ts, impact = excluded.impact, " +
        "fetched_at = excluded.fetched_at, stale = 0, data_json = excluded.data_json",
      eventId, item.title, String(item.ts), item.importance, item.source ?? "provider", nowIso, JSON.stringify(item),
    );
    storeCalendarEvent(db, item, nowIso);
  }
}

/** Saves the performance of each sector. */
function upsertSectors(db: Database, items: Item[], nowIso: string): void {
  for (const item of items) {
    db.run(
      "INSERT INTO sector_performance (sector, ts, perf_json, source, fetched_at, stale) VALUES (?, ?, ?, ?, ?, 0) " +
        "ON CONFLICT(sector, ts, source) DO UPDATE SET perf_json = excluded.perf_json, " +
        "fetched_at = excluded.fetched_at, stale = 0",
      item.sector ?? "All", String(item.ts ?? nowIso.slice(0, 10)), JSON.stringify(item.perf ?? item),
      item.source ?? "provider", nowIso,
    );
  }
}

/** Saves the name, sector and industry of a symbol. */
function upsertSecurity(db: Database, symbol: string, item: Item, nowIso: string): void {
  db.run(
    "INSERT INTO securities (symbol, name, sector, industry, source, fetched_at, stale) VALUES (?, ?, ?, ?, ?, ?, 0) " +
      "ON CONFLICT(symbol) DO UPDATE SET name = excluded.name, sector = excluded.sector, " +
      "industry = excluded.industry, source = excluded.source, fetched_at = excluded.fetched_at, stale = 0",
    symbol, item.name ?? symbol, item.sector ?? "", item.industry ?? "", item.source ?? "provider", nowIso,
  );
}

/** Stores one vendor answer (not price bars) in one transaction; rows already there are updated. */
export function upsert(
  db: OfficeDb,
  kind: Exclude<CacheKind, "prices_ohlcv">,
  key: string | null,
  answer: unknown,
  nowIso: string,
): void {
  const items = (Array.isArray(answer) ? answer : [answer]) as Item[];
  const symbol = key ?? "";
  // One transaction: a crash halfway must not leave a partial answer that looks fresh.
  db.transaction(() => {
    const [filter, params] = where(kind, key);
    db.run(`UPDATE ${kind} SET stale = 0 ${filter}`, ...params);
    if (kind === "earnings") upsertEarnings(db, symbol, items, nowIso);
    else if (kind === "insider") upsertInsider(db, symbol, items, nowIso);
    else if (kind === "news") upsertNews(db, symbol, items, nowIso);
    else if (kind === "macro_series") upsertMacro(db, key, items, nowIso);
    else if (kind === "econ_calendar") upsertEconCalendar(db, items, nowIso);
    else if (kind === "sector_performance") upsertSectors(db, items, nowIso);
    else if (kind === "securities") upsertSecurity(db, symbol, answer as Item, nowIso);
    else upsertDocument(db, kind, symbol, answer as Item, nowIso);
  });
}
