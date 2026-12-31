/** Reads the news sources the user enabled, for the watched and held tickers, into the news table. */
import { toIso } from "../../clock.ts";
import { NEWS_WINDOW_MS } from "../../data/cache.ts";
import { storedTime } from "../../data/price-window.ts";
import { discoverTickers } from "../../data/refresh.ts";
import { fetchFeed } from "../../data/vendors/rss-news.ts";
import { errorText, logger } from "../../log.ts";
import {
  addNewsSource, insertNews, listNewsSources, updateNewsSourceStatus, type NewsSourceRow,
} from "../../storage/office/news.ts";
import { openTradeTickers } from "../../storage/office/orders.ts";
import { latest } from "./bar-times.ts";
import { lastRun, recordRun, type Job, type JobContext } from "./job.ts";

const log = logger("runtime.news");
const NAME = "news_ingestion";
// Every poll looks back at least this far: a ticker just added to the watchlist has no news yet.
const MIN_WINDOW = 24 * 3_600_000;

type Outcome = { count: number; errors: string[] };

/** Stores every item of one RSS or Atom feed, tagged with the followed tickers it names in capitals. */
async function ingestFeed(
  { db }: JobContext, source: NewsSourceRow, tickers: string[], download: typeof fetchFeed,
): Promise<Outcome> {
  const items = await download(source.url ?? "", source.name);
  for (const item of items) {
    const words = (`${item.headline} ${item.summary ?? ""}`.match(/\b[A-Z][A-Z.]*\b/g) ?? []) as string[];
    insertNews(db, {
      headline: item.headline,
      summary: item.summary,
      fullText: null,
      url: item.url,
      sourceId: source.id,
      source: source.name,
      provider: "rss",
      publishedTs: item.published_at.replace(/Z$/, "+00:00"), // the form feed items are stored in
      tickers: tickers.filter((ticker) => words.includes(ticker)),
    });
  }
  return { count: items.length, errors: [] };
}

/** Stores the market news of the tickers, 50 at a time; a batch that fails does not stop the next ones. */
async function ingestMarketNews(
  context: JobContext, source: NewsSourceRow, tickers: string[], now: Date,
): Promise<Outcome> {
  let start = new Date(now.getTime() - MIN_WINDOW);
  if (source.last_fetch_ts) {
    // After a long stop, restart from the last success (a week at most).
    const last = storedTime(source.last_fetch_ts);
    if (!last) throw new Error(`Unreadable last fetch time: ${source.last_fetch_ts}`);
    start = latest(new Date(now.getTime() - NEWS_WINDOW_MS), last < start ? last : start);
  }
  const seen = new Set<string>();
  const errors: string[] = [];
  for (let from = 0; from < tickers.length; from += 50) {
    const batch = tickers.slice(from, from + 50);
    try {
      for (const article of await context.cache.fetchNews(batch, start, now)) {
        const headline = article.headline.trim();
        const url = article.url.trim();
        if (!headline || !url || seen.has(url)) continue;
        seen.add(url);
        const tagged = article.symbols.map((symbol) => symbol.toUpperCase()).filter((symbol) => batch.includes(symbol));
        insertNews(context.db, {
          headline,
          summary: article.summary,
          fullText: null,
          url,
          sourceId: source.id,
          source: article.source || "news",
          provider: source.provider,
          publishedTs: article.published_at,
          tickers: [...new Set(tagged.length ? tagged : batch)].sort(),
        });
      }
    } catch (error) {
      log.warning(`${source.provider} news fetch failed for ${batch.join(", ")}: ${errorText(error)}`);
      errors.push(errorText(error));
    }
  }
  return { count: seen.size, errors };
}

/** Polls one source, records how it went and announces what arrived. */
async function ingestSource(
  context: JobContext, source: NewsSourceRow, tickers: string[], now: Date, download: typeof fetchFeed,
): Promise<void> {
  const { db, events } = context;
  /** Keeps `last_fetch_ts` at the last success, where the next poll restarts. */
  const markFailed = (error: string): void =>
    updateNewsSourceStatus(db, { sourceId: source.id, status: "unavailable", lastError: error.slice(0, 200) });
  try {
    let outcome: Outcome;
    if (source.provider === "rss") outcome = await ingestFeed(context, source, tickers, download);
    else if (source.provider === "alpaca" || source.provider === "openbb") {
      outcome = await ingestMarketNews(context, source, tickers, now);
    } else throw new Error(`Unknown news provider: ${source.provider}`);

    if (outcome.errors.length) markFailed(outcome.errors[0]!);
    else updateNewsSourceStatus(db, { sourceId: source.id, status: "ok", lastError: null, lastFetchTs: toIso(now) });
    if (outcome.count > 0) {
      events.append({
        type: "news.ingested",
        subject: `source:${source.id}`,
        payload: { source_id: source.id, count: outcome.count },
        actor: "scheduler",
      });
    }
  } catch (error) {
    log.warning(`News source ${source.name} unavailable: ${errorText(error)}`);
    markFailed(errorText(error));
  }
}

/** Reads every enabled news source now; `download` reads the feeds and is replaced in tests. */
export async function refreshNews(
  context: JobContext, now: Date = context.office.flow.clock(), download: typeof fetchFeed = fetchFeed,
): Promise<void> {
  const { db } = context;
  recordRun(context.events, NAME, now);
  if (!listNewsSources(db).length) addNewsSource(db, { provider: "alpaca", name: "Alpaca News" });
  const tickers = [...new Set([...discoverTickers(db), ...openTradeTickers(db)])].sort();
  if (!tickers.length) return;
  for (const source of listNewsSources(db).filter((row) => row.enabled)) {
    await ingestSource(context, source, tickers, now, download);
  }
}

/** The job that reads the news every `news.interval_minutes`. */
export function newsJob(context: JobContext): Job {
  return {
    name: NAME,
    storesRuns: true,
    /** One interval after the last run. */
    nextRun(now) {
      const last = lastRun(context.db, NAME);
      if (!last) return now;
      return latest(new Date(last.getTime() + context.office.settings.news.interval_minutes * 60_000), now);
    },
    /** Reads the sources. */
    run(now) {
      return refreshNews(context, now);
    },
  };
}
