import assert from "node:assert/strict";
import { test } from "node:test";
import type { NewsArticle } from "../../../src/data/contracts.ts";
import { newsJob, refreshNews } from "../../../src/runtime/jobs/news.ts";
import { addNewsSource, listNewsSources, queryNews } from "../../../src/storage/office/news.ts";
import { addWatchlist } from "../../../src/storage/office/tickers.ts";
import { jobWorld } from "./world.ts";

const DAY = 86_400_000;
const NOW = new Date("2026-11-24T12:00:00Z");

/** One article about a ticker. */
function article(headline: string, url: string, ...symbols: string[]): NewsArticle {
  return { headline, summary: null, url, published_at: "2026-11-24T10:00:00Z", source: "Reuters", symbols };
}

/** An office watching the tickers, with a news vendor whose articles and outages the test controls. */
function world(articles: NewsArticle[] = [], watched = ["AAPL", "NVDA"]) {
  const vendor = { articles, down: false, starts: [] as Date[] };
  const desk = jobWorld({
    now: NOW,
    feeds: {
      news: async (_account, _symbols, start) => {
        vendor.starts.push(start);
        if (vendor.down) throw new Error("news feed is down");
        return vendor.articles;
      },
    },
  });
  for (const ticker of watched) addWatchlist(desk.db, { ticker });
  return { ...desk, vendor };
}

test("stores the news once, tagged with its tickers, and seeds the default source", async () => {
  const desk = world([
    article("Apple chip news", "https://example.com/a", "AAPL"),
    article("Same story", "https://example.com/a", "AAPL"),
    article("Chips rally", "https://example.com/n", "TSM"), // none of ours: tagged with the batch
    article("", "https://example.com/empty", "AAPL"),
  ]);
  await newsJob(desk.context).run(NOW);
  await refreshNews(desk.context, NOW);
  assert.deepEqual(
    listNewsSources(desk.db).map((s) => [s.provider, s.name, s.status, s.last_fetch_ts]),
    [["alpaca", "Alpaca News", "ok", "2026-11-24T12:00:00Z"]],
  );
  const stored = queryNews(desk.db).map((n) => [n.headline, n.provider, n.tickers]).sort();
  assert.deepEqual(stored, [["Apple chip news", "alpaca", ["AAPL"]], ["Chips rally", "alpaca", ["AAPL", "NVDA"]]]);
  assert.deepEqual(desk.column("SELECT actor FROM events WHERE type = 'news.ingested'"), ["scheduler", "scheduler"]);
});

test("a failing source is marked unavailable and the others are still read", async () => {
  const desk = world();
  desk.vendor.down = true;
  addNewsSource(desk.db, { provider: "alpaca", name: "Alpaca News" });
  addNewsSource(desk.db, { provider: "nonsense", name: "Unknown" });
  addNewsSource(desk.db, { provider: "rss", name: "Feed", url: "https://example.com/rss" });
  await refreshNews(desk.context, NOW, async () => [{
    headline: "Apple (AAPL) beats a record", summary: "The CEO said so.", url: "https://example.com/r",
    published_at: "2026-11-24T10:00:00Z", source: "Feed",
  }]);
  assert.deepEqual(listNewsSources(desk.db).map((s) => [s.status, s.last_error]), [
    ["unavailable", "news feed is down"],
    ["unavailable", "Unknown news provider: nonsense"],
    ["ok", null],
  ]);
  const [item] = queryNews(desk.db);
  assert.deepEqual([item!.tickers.sort(), item!.published_ts], [
    ["AAPL"], "2026-11-24T10:00:00+00:00",
  ]);
});

test("after a long stop the poll restarts from the last success, a week at most", async () => {
  const desk = world();
  /** Polls the given number of days after the start. */
  const poll = (days: number) => refreshNews(desk.context, new Date(NOW.getTime() + days * DAY));
  await poll(0);
  desk.vendor.down = true;
  await poll(2); // a failure does not move the starting point
  desk.vendor.down = false;
  await poll(3);
  assert.deepEqual(desk.vendor.starts.at(-1), NOW);
  await poll(30);
  assert.deepEqual(desk.vendor.starts.at(-1), new Date(NOW.getTime() + 23 * DAY));
});

test("with no ticker to follow nothing is asked", async () => {
  const desk = world([], []);
  await refreshNews(desk.context, NOW);
  assert.deepEqual(desk.vendor.starts, []);
});

test("runs every news.interval_minutes, counted from the stored run", async () => {
  const desk = world();
  assert.deepEqual(newsJob(desk.context).nextRun(NOW), NOW);
  await newsJob(desk.context).run(NOW);
  assert.deepEqual(newsJob(desk.context).nextRun(NOW), new Date(NOW.getTime() + 15 * 60_000));
});
