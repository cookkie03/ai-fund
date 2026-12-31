/** News sources, news items, their usage and calendar events. */
import { systemClock, toIso } from "../../clock.ts";
import { logger } from "../../log.ts";
import type { Param } from "../database.ts";
import type { OfficeDb } from "../office-db.ts";
import { jsonText } from "./json-text.ts";

const log = logger("storage.office.news");

export type NewsUsageKind = "read" | "cited" | "forwarded";

export type NewsRow = {
  id: number;
  symbol: string | null;
  headline: string;
  summary: string | null;
  full_text: string | null;
  published_at: string;
  source: string;
  fetched_at: string;
  stale: number;
  url: string | null;
  source_id: number | null;
  provider: string;
  published_ts: string | null;
  fetched_ts: string | null;
  tickers_json: string;
  themes_json: string;
  image_url: string | null;
  has_full_text: number;
};
/** A news item with its lists decoded. */
export type NewsItem = Omit<NewsRow, "tickers_json" | "themes_json" | "has_full_text"> & {
  tickers: string[];
  themes: string[];
  has_full_text: boolean;
};
export type NewsSourceRow = {
  id: number;
  provider: string;
  name: string;
  url: string | null;
  enabled: number;
  status: string;
  last_fetch_ts: string | null;
  last_error: string | null;
};
export type CalendarEventRow = {
  id: number;
  kind: "macro" | "earnings";
  ts: string;
  title: string;
  country: string | null;
  ticker: string | null;
  importance: "low" | "medium" | "high" | null;
  actual: number | null;
  forecast: number | null;
  previous: number | null;
  source: string;
  fetched_at: string;
};

/** The latest news, filtered by ticker, theme, text or start time. */
export function queryNews(db: OfficeDb, filters: {
  ticker?: string | null;
  theme?: string | null;
  q?: string | null;
  since?: string | null;
  limit?: number;
} = {}): NewsItem[] {
  const { ticker, theme, q, since } = filters;
  let sql = "SELECT * FROM news WHERE 1=1";
  const params: Param[] = [];
  if (ticker) {
    sql += " AND (tickers_json LIKE ? OR headline LIKE ?)";
    params.push(`%"${ticker.toUpperCase()}"%`, `%${ticker}%`);
  }
  if (since) {
    sql += " AND published_ts >= ?";
    params.push(since);
  }
  if (q) {
    sql += " AND (headline LIKE ? OR summary LIKE ?)";
    params.push(`%${q}%`, `%${q}%`);
  }
  sql += " ORDER BY published_ts DESC, id DESC LIMIT ?";
  params.push(filters.limit ?? 50);
  const items = db.all<NewsRow>(sql, ...params).map(({ tickers_json, themes_json, has_full_text, ...row }) => ({
    ...row,
    tickers: JSON.parse(tickers_json || "[]") as string[],
    themes: JSON.parse(themes_json || "[]") as string[],
    has_full_text: Boolean(has_full_text),
  }));
  if (!theme) return items;
  return items.filter((item) => item.themes.some((name) => name.toLowerCase() === theme.toLowerCase()));
}

/** Calendar events of one kind in time order. */
export function queryCalendar(db: OfficeDb, filters: {
  kind: "macro" | "earnings";
  fromTs?: string | null;
  toTs?: string | null;
  tickers?: string[] | null;
}): CalendarEventRow[] {
  let sql = "SELECT * FROM calendar_events WHERE kind = ?";
  const params: Param[] = [filters.kind];
  if (filters.fromTs) {
    sql += " AND ts >= ?";
    params.push(filters.fromTs);
  }
  if (filters.toTs) {
    sql += " AND ts <= ?";
    params.push(filters.toTs);
  }
  if (filters.tickers?.length) {
    sql += ` AND ticker IN (${filters.tickers.map(() => "?").join(",")})`;
    params.push(...filters.tickers.map((ticker) => ticker.toUpperCase()));
  }
  return db.all<CalendarEventRow>(`${sql} ORDER BY ts ASC, id ASC`, ...params);
}

/** Adds a news source and returns its id. */
export function addNewsSource(db: OfficeDb, source: {
  provider: string;
  name: string;
  url?: string | null;
  enabled?: number | boolean;
}): number {
  return db.run(
    "INSERT INTO news_sources (provider, name, url, enabled, status) VALUES (?, ?, ?, ?, 'ok')",
    source.provider, source.name, source.url, source.enabled ?? 1,
  ).id;
}

/** Every source with the number of its items of the last 24 hours. */
export function listNewsSources(db: OfficeDb): (NewsSourceRow & { items_24h: number })[] {
  return db.all<NewsSourceRow & { items_24h: number }>(
    "SELECT s.*, (SELECT COUNT(*) FROM news n WHERE n.source_id = s.id " +
      "AND julianday(n.published_ts) >= julianday('now', '-1 day')) AS items_24h FROM news_sources s ORDER BY s.id",
  );
}

/** Switches a source on or off; false when it does not exist. */
export function setNewsSourceEnabled(db: OfficeDb, sourceId: number, enabled: number | boolean): boolean {
  return db.run("UPDATE news_sources SET enabled = ? WHERE id = ?", enabled, sourceId).changes > 0;
}

/** Deletes a source; false when it does not exist. */
export function removeNewsSource(db: OfficeDb, sourceId: number): boolean {
  return db.run("DELETE FROM news_sources WHERE id = ?", sourceId).changes > 0;
}

/** Records how the last fetch of a source went. */
export function updateNewsSourceStatus(db: OfficeDb, result: {
  sourceId: number;
  status: string;
  lastError?: string | null;
  lastFetchTs?: string | null;
}): void {
  db.run(
    "UPDATE news_sources SET status = ?, last_error = ?, last_fetch_ts = COALESCE(?, last_fetch_ts) WHERE id = ?",
    result.status, result.lastError, result.lastFetchTs, result.sourceId,
  );
}

/** Stores a news item and returns its id; an item with a known URL is updated instead. */
export function insertNews(db: OfficeDb, news: {
  headline: string;
  summary: string | null;
  fullText: string | null;
  url: string | null;
  sourceId: number | null;
  source: string;
  provider: string;
  publishedTs: string;
  tickers?: string[] | string;
  themes?: string[] | string;
  imageUrl?: string | null;
  hasFullText?: number | boolean;
  fetchedTs?: string;
}): number {
  const { headline, summary, fullText, url, publishedTs } = news;
  const fetchedTs = news.fetchedTs ?? toIso(systemClock());
  const tickersJson = jsonText(news.tickers ?? "[]");
  const hasFullText = news.hasFullText ?? 0;
  return db.transaction(() => {
    if (url) {
      const known = db.get<{ id: number; tickers_json: string }>("SELECT id, tickers_json FROM news WHERE url = ?", url);
      if (known) {
        db.run(
          "UPDATE news SET headline = ?, summary = COALESCE(?, summary), " +
            "full_text = COALESCE(?, full_text), has_full_text = MAX(?, has_full_text), " +
            "tickers_json = ?, fetched_at = ?, stale = 0 WHERE id = ?",
          headline, summary, fullText, hasFullText, mergeTickers(known.tickers_json, tickersJson), fetchedTs, known.id,
        );
        return known.id;
      }
    }
    return db.run(
      "INSERT INTO news (headline, summary, full_text, url, source_id, source, provider, published_ts, " +
        "fetched_ts, tickers_json, themes_json, image_url, has_full_text, published_at, fetched_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      headline, summary, fullText, url, news.sourceId, news.source, news.provider, publishedTs,
      fetchedTs, tickersJson, jsonText(news.themes ?? "[]"), news.imageUrl, hasFullText, publishedTs, fetchedTs,
    ).id;
  });
}

/** The tickers of both lists, sorted; the new list as it is when one of them is unreadable. */
function mergeTickers(known: string, incoming: string): string {
  try {
    const all = [...JSON.parse(known || "[]"), ...JSON.parse(incoming || "[]")];
    return JSON.stringify([...new Set(all.filter(Boolean).map(String))].sort());
  } catch (error) {
    log.warning("News tickers unreadable, keeping the new ones", error);
    return incoming;
  }
}

/** Records that news items were read, cited or forwarded; returns the ids of the records. */
export function logNewsUsage(db: OfficeDb, usage: {
  newsId?: number | null;
  newsIds?: number[] | null;
  agent?: string | null;
  kind?: NewsUsageKind;
  cycleId?: number | null;
  chatId?: number | null;
  toolCallId?: number | null;
  topic?: string | null;
  note?: string | null;
  ts?: string;
}): number[] {
  const ts = usage.ts ?? toIso(systemClock());
  const kind = usage.kind ?? "read";
  const agent = usage.agent ?? null;
  const newsIds = usage.newsIds ?? (usage.newsId == null ? [] : [usage.newsId]);
  return db.transaction(() =>
    newsIds.map((newsId) => {
      const id = db.run(
        "INSERT INTO news_usage (news_id, agent, kind, ts, cycle_id, chat_id, tool_call_id, topic, note) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        newsId, agent, kind, ts, usage.cycleId, usage.chatId, usage.toolCallId, usage.topic, usage.note,
      ).id;
      db.eventLog?.append({
        type: "news.used",
        subject: `news:${newsId}`,
        payload: { news_id: newsId, agent, kind, ts },
        actor: agent || "system",
      });
      return id;
    }),
  );
}

/** Stores a calendar event, or fills in the figures of one already stored. */
export function insertCalendarEvent(db: OfficeDb, event: {
  kind: "macro" | "earnings";
  ts: string;
  title: string;
  country?: string | null;
  ticker?: string | null;
  importance?: "low" | "medium" | "high" | null;
  actual?: number | null;
  forecast?: number | null;
  previous?: number | null;
  source?: string;
  fetchedAt?: string;
}): number {
  return db.run(
    "INSERT INTO calendar_events (kind, ts, title, country, ticker, importance, actual, forecast, previous, " +
      "source, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT(kind, ts, title, ticker) DO UPDATE SET " +
      "actual = COALESCE(excluded.actual, actual), forecast = COALESCE(excluded.forecast, forecast), " +
      "previous = COALESCE(excluded.previous, previous), importance = COALESCE(excluded.importance, importance)",
    event.kind, event.ts, event.title, event.country, event.ticker, event.importance,
    event.actual, event.forecast, event.previous, event.source ?? "openbb", event.fetchedAt ?? toIso(systemClock()),
  ).id;
}
