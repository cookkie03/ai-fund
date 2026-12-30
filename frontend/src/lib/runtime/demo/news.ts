/** The invented news, their sources and the calendar. */
import type { ReadAnswer } from "../client.ts"
import { ago, ahead, DAY, HOUR, MIN, NotFound, type DemoReads, textOf } from "./base.ts"
import { LEDGER } from "./portfolio.ts"
import { isWatched } from "./state.ts"

type Item = ReadAnswer<"news">["items"][number]
type CalendarEvent = ReadAnswer<"calendar">[number]

const NEWS = [
  { ticker: "NVDA", source: "Reuters", headline: "Nvidia lifts guidance as data-center demand outruns supply", summary: "The company said accelerator orders extend into next year; margins stay near record highs.", themes: ["semiconductors", "earnings"], age: 42 * MIN },
  { ticker: "AMD", source: "Bloomberg", headline: "AMD wins a second hyperscaler for its latest accelerators", summary: "The deal adds volume in the second half, though pricing pressure remains.", themes: ["semiconductors"], age: 2 * HOUR },
  { ticker: "AVGO", source: "FT", headline: "Broadcom weighs a larger buyback after strong networking sales", summary: "Management pointed to custom silicon as the fastest-growing segment.", themes: ["semiconductors", "capital allocation"], age: 4 * HOUR },
  { ticker: "JPM", source: "WSJ", headline: "Banks brace for slower loan growth as rates stay higher", summary: "Analysts expect net interest income to peak this quarter.", themes: ["banks", "rates"], age: 5 * HOUR },
  { ticker: "GOOGL", source: "Reuters", headline: "Regulators widen their review of search distribution deals", summary: "A ruling is expected within weeks; remedies could reshape default placements.", themes: ["regulation", "internet"], age: 7 * HOUR },
  { ticker: "LLY", source: "Bloomberg", headline: "Eli Lilly expands manufacturing capacity for its weight-loss franchise", summary: "The new line should ease supply constraints from next quarter.", themes: ["health care"], age: 9 * HOUR },
  { ticker: "MSFT", source: "CNBC", headline: "Microsoft previews enterprise agents for its productivity suite", summary: "Pricing stays per seat, with usage-based add-ons for heavy users.", themes: ["software", "ai"], age: 11 * HOUR },
  { ticker: "XOM", source: "Reuters", headline: "Oil slips as inventories build for a third week", summary: "Refining margins narrow while demand stays steady.", themes: ["energy"], age: 13 * HOUR },
  { ticker: "AAPL", source: "FT", headline: "Apple services growth offsets a softer hardware quarter", summary: "Wearables lagged, but the installed base keeps expanding.", themes: ["hardware", "earnings"], age: 15 * HOUR },
  { ticker: "COST", source: "WSJ", headline: "Costco membership renewals hold near record levels", summary: "Traffic stays resilient even as basket sizes normalize.", themes: ["retail"], age: 20 * HOUR },
]

/** True when the account holds this ticker. */
const isHeld = (ticker: string | null) => LEDGER.some((p) => p.ticker === ticker)

/** The news, newest first. */
function news(): Item[] {
  return NEWS.map((n, i): Item => ({
    id: 700 + i, headline: n.headline, summary: n.summary, url: null, source: n.source, provider: "rss",
    published_ts: ago(n.age), fetched_ts: ago(n.age - 4 * MIN), tickers: [n.ticker], themes: n.themes, image_url: null,
    has_full_text: true, in_portfolio: isHeld(n.ticker), in_watchlist: isWatched(n.ticker),
    usage: { reads: (i * 3) % 7, citations: i % 3, forwards: i % 2 },
  }))
}

/** One event of the calendar, some days from now; macro events have no ticker. */
const event = (
  id: number, ticker: string | null, title: string, days: number, importance: "high" | "medium",
  forecast: number, previous: number,
) => ({ id, ticker, title, days, importance, forecast, previous })

const CALENDAR = [
  event(800, "NVDA", "NVIDIA — Q3 results", 12, "high", 0.92, 0.81),
  event(801, "MSFT", "Microsoft — Q1 results", 6, "high", 3.14, 2.99),
  event(802, null, "US CPI (month over month)", 3, "high", 0.2, 0.3),
  event(803, null, "FOMC rate decision", 9, "high", 4.25, 4.25),
  event(804, null, "Initial jobless claims", 1, "medium", 221_000, 218_000),
  event(805, "AMD", "AMD — Q3 results", 18, "medium", 0.74, 0.69),
]

export const newsReads = {
  news: (q) => ({
    items: news()
      .filter((n) => !q.ticker || n.tickers.includes(textOf(q.ticker).toUpperCase()))
      .filter((n) => !q.theme || n.themes.includes(textOf(q.theme)))
      .filter((n) => `${n.headline} ${n.summary}`.toLowerCase().includes(textOf(q.q).toLowerCase()))
      .filter((n) => (q.scope === "portfolio" ? n.in_portfolio : q.scope === "watchlist" ? n.in_watchlist : true))
      .slice(0, Number(q.limit ?? 50)),
    next_before: null,
  }),
  news_item: (q) => {
    const item = news().find((n) => n.id === Number(q.id))
    if (!item) throw new NotFound("News item not found")
    return {
      ...item,
      full_text: `${item.summary}\n\nThe full article is not part of the demo dataset.`,
      usage_detail: [{ agent: "market_analyst", kind: "read", ts: ago(HOUR), cycle_id: 2, chat_id: null, topic: "NVDA", note: null }],
    }
  },
  news_sources: () => [
    { id: 1, provider: "rss", name: "Reuters — markets", url: "https://example.com/reuters.xml", enabled: 1, status: "ok", last_fetch_ts: ago(12 * MIN), last_error: null, items_24h: 42 },
    { id: 2, provider: "rss", name: "Bloomberg — technology", url: "https://example.com/bloomberg.xml", enabled: 1, status: "ok", last_fetch_ts: ago(20 * MIN), last_error: null, items_24h: 27 },
    { id: 3, provider: "alpaca", name: "Alpaca news", url: null, enabled: 0, status: "unavailable", last_fetch_ts: null, last_error: "Demo: no provider credentials.", items_24h: 0 },
  ],
  calendar: (q) => CALENDAR
    .map(({ days, ...e }): CalendarEvent => ({
      ...e, kind: e.ticker ? "earnings" : "macro", ts: ahead(days * DAY), country: "US", actual: null, source: "demo",
      in_portfolio: isHeld(e.ticker), in_watchlist: isWatched(e.ticker),
    }))
    .filter((e) => !q.kind || e.kind === q.kind),
} satisfies DemoReads
