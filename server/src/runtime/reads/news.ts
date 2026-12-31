/** News items, news sources and calendar events. */
import { toIso } from "../../clock.ts";
import type { Param } from "../../storage/database.ts";
import type {
  CalendarEventRow, NewsRow, NewsSourceRow, NewsUsageKind,
} from "../../storage/office/news.ts";
import { listWatchlist } from "../../storage/office/tickers.ts";
import type { ReadContext } from "../types.ts";
import { portfolio } from "./portfolio.ts";

/** The tickers held and watched, in upper case. */
function myTickers(context: ReadContext) {
  const positions = portfolio(context)?.positions ?? [];
  return {
    held: new Set(positions.flatMap((item) => {
      const symbol = item.ticker || item.symbol;
      return symbol ? [String(symbol).toUpperCase()] : [];
    })),
    watched: new Set(listWatchlist(context.db).map((item) => item.ticker.toUpperCase())),
  };
}

/** One use of a news item by an agent. */
export type NewsUsageEntry = {
  agent: string | null;
  kind: NewsUsageKind;
  ts: string;
  cycle_id: number | null;
  chat_id: number | null;
  topic: string | null;
  note: string | null;
};
export type NewsSource = Omit<NewsSourceRow, "status"> & {
  status: "ok" | "error" | "unavailable";
  items_24h: number;
};
export type NewsItem = ReturnType<typeof newsView>;

/** A news row as the cockpit shows it, with how the agents used it. */
function newsView(context: ReadContext, row: NewsRow, mine: ReturnType<typeof myTickers>) {
  const tickers: string[] = JSON.parse(row.tickers_json || "[]");
  const uses = new Map(
    context.db.all<{ kind: NewsUsageKind; cnt: number }>(
      "SELECT kind, COUNT(*) AS cnt FROM news_usage WHERE news_id = ? GROUP BY kind", row.id,
    )
      .map((use) => [use.kind, use.cnt]),
  );
  return {
    id: row.id,
    headline: row.headline,
    summary: row.summary,
    url: row.url,
    source: row.source,
    provider: row.provider,
    published_ts: String(row.published_ts),
    fetched_ts: String(row.fetched_ts),
    tickers,
    themes: JSON.parse(row.themes_json || "[]") as string[],
    image_url: row.image_url,
    has_full_text: Boolean(row.has_full_text),
    in_portfolio: tickers.some((ticker) => mine.held.has(ticker.toUpperCase())),
    in_watchlist: tickers.some((ticker) => mine.watched.has(ticker.toUpperCase())),
    usage: { reads: uses.get("read") ?? 0, citations: uses.get("cited") ?? 0, forwards: uses.get("forwarded") ?? 0 },
  };
}

/**
 * One page of news, newest first. `scope` is "all", "portfolio" or "watchlist"; `next_before` is where
 * the next page starts. Scope and theme are applied to the page, so it can hold fewer items than `limit`.
 */
export function newsItems(
  context: ReadContext,
  args: {
    ticker?: string | null;
    theme?: string | null;
    source_id?: number | null;
    provider?: string | null;
    scope?: string;
    q?: string | null;
    before?: string | null;
    limit?: number;
  } = {},
) {
  let sql = "SELECT * FROM news WHERE 1=1";
  const params: Param[] = [];
  if (args.ticker) {
    sql += " AND (tickers_json LIKE ? OR headline LIKE ?)";
    params.push(`%"${args.ticker.toUpperCase()}"%`, `%${args.ticker}%`);
  }
  if (args.source_id != null) {
    sql += " AND source_id = ?";
    params.push(args.source_id);
  }
  if (args.provider) {
    sql += " AND provider = ?";
    params.push(args.provider);
  }
  if (args.before) {
    sql += " AND published_ts < ?";
    params.push(args.before);
  }
  if (args.q) {
    sql += " AND (headline LIKE ? OR summary LIKE ?)";
    params.push(`%${args.q}%`, `%${args.q}%`);
  }
  const limit = args.limit ?? 50;
  params.push(limit + 1);
  const found = context.db.all<NewsRow>(`${sql} ORDER BY published_ts DESC, id DESC LIMIT ?`, ...params);
  const rows = found.length > limit ? found.slice(0, limit) : found;
  const mine = myTickers(context);
  const theme = args.theme?.toLowerCase();
  const items = rows.map((row) => newsView(context, row, mine)).filter((item) =>
    !(args.scope === "portfolio" && !item.in_portfolio) &&
    !(args.scope === "watchlist" && !item.in_watchlist) &&
    !(theme && !item.themes.some((name) => name.toLowerCase() === theme)));
  return { items, next_before: found.length > limit ? rows.at(-1)?.published_ts ?? null : null };
}

/** One news item with its full text and every use of it, or null. */
export function newsItem(context: ReadContext, args: { id: number }) {
  const row = context.db.get<NewsRow>("SELECT * FROM news WHERE id = ?", args.id);
  if (!row) return null;
  return {
    ...newsView(context, row, myTickers(context)),
    full_text: row.full_text,
    usage_detail: context.db.all<NewsUsageEntry>(
      "SELECT agent, kind, ts, cycle_id, chat_id, topic, note FROM news_usage WHERE news_id = ? " +
        "ORDER BY ts DESC, id DESC",
      args.id,
    ),
  };
}

/** Every news source with the number of its items of the last 24 hours. */
export function newsSources(context: ReadContext) {
  return context.db.all<NewsSource>(
    "SELECT s.*, (SELECT COUNT(*) FROM news n WHERE n.source_id = s.id " +
      "AND julianday(n.published_ts) >= julianday(?, '-1 day')) AS items_24h FROM news_sources s ORDER BY s.id",
    toIso(context.clock()),
  );
}

/** Calendar events in time order. */
export function calendarEvents(
  context: ReadContext,
  args: { from?: string | null; to?: string | null; kind?: string | null } = {},
) {
  let sql = "SELECT * FROM calendar_events WHERE 1=1";
  const params: Param[] = [];
  if (args.kind) {
    sql += " AND kind = ?";
    params.push(args.kind);
  }
  if (args.from) {
    sql += " AND ts >= ?";
    params.push(args.from);
  }
  if (args.to) {
    sql += " AND ts <= ?";
    params.push(args.to);
  }
  const mine = myTickers(context);
  return context.db.all<CalendarEventRow>(`${sql} ORDER BY ts ASC, id ASC`, ...params).map((row) => ({
    id: row.id,
    kind: row.kind,
    ts: row.ts,
    title: row.title,
    country: row.country,
    ticker: row.ticker,
    importance: row.importance,
    actual: row.actual,
    forecast: row.forecast,
    previous: row.previous,
    source: row.source,
    in_portfolio: Boolean(row.ticker && mine.held.has(row.ticker.toUpperCase())),
    in_watchlist: Boolean(row.ticker && mine.watched.has(row.ticker.toUpperCase())),
  }));
}
