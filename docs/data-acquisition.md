# Data acquisition

How data goes from a vendor to the database and to whoever reads it (issues #18, #27).

```text
vendor -> adapter (data/vendors/) -> cache (data/cache.ts) -> account database -> agents, cockpit
              ^                          ^
   contract: data/contracts.ts    who asks: the refresh and news jobs, or a reader that finds the data old
```

All paths are under `server/src/`.

## Vendors

`data/routes.ts` has the table: for each kind of data, the adapter of each vendor. The setting `data.vendor.<kind>` (Settings → Data) lists the vendors to ask, in order. The next one is asked only when the previous one is unavailable or refuses. A name that cannot serve the data is skipped with a warning.

| Kind | Vendors (the first is the default) |
|---|---|
| prices, fx, ratios, ratings, securities, sector performance | yfinance |
| fundamentals | sec, yfinance |
| news | alpaca, yfinance (plus the RSS sources added in the News page) |
| macro calendar | nasdaq, fred, bea, federal_reserve (all merged) |
| earnings calendar | nasdaq |
| macro series | fred, federal_reserve, oecd |
| insider trades | sec |

Keys: FRED needs `fred_api_key`, Alpaca the keys of the account; the others none. The SEC needs the **SEC user agent** setting. yfinance, nasdaq and the Yahoo data are unofficial access for personal use; check the terms before relying on a vendor. Limits and terms: [yahoo-finance.md](research/yahoo-finance.md), [alpaca-data-vendor.md](research/alpaca-data-vendor.md).

A vendor that is not in the table needs its adapter first. Stored rows name their source as `openbb:<vendor>`, a name kept so that existing data stays valid.

## When

- The data refresh job reads each kind at the intervals of `data/adaptive.ts` (daily prices at the bar timeframe, news every 15 minutes, the rest from 1 to 24 hours), up to 4 times slower far from price levels or with the market closed.
- News is also read every `news.interval_minutes`.
- A reader that finds data older than its limit (`data/cache.ts`) asks the vendor first.

Tickers are the watchlist, the held positions and the open trades.

## Prices

The first fill asks for the history of each bar size (`HISTORY_DAYS` in `data/price-window.ts`; Yahoo limits the short ones). Later requests start a few bars before the last stored one: the overlap completes the bar that was open and reveals a restatement (a stock split), and then the whole window is fetched again.

## Errors and old data

- A failed fetch keeps the old rows, marked `stale`, and the reader gets them marked. With nothing stored, the error reaches the reader: "no data" never means "the read failed".
- No news this week, or no earnings, is a normal answer. An empty answer over data we already have is not.
- A rate limit pauses that kind, longer each time (`data/backoff.ts`).
- The read `extractors` shows last success, next fetch and last error for each kind; `news_sources` for each news source.

## Economic calendar

One contract, `EconomicEvent`, one parser per vendor, one merged answer ([ADR 0011](adr/0011-one-contract-per-data-feature.md), `data/economic-calendar.ts`). A vendor that fails is logged and skipped; no events plus a failure is an error, never "nothing planned". Nasdaq and the other vendors give their own time zones: the conversion is only in `data/vendor-times.ts`. The macro alert wakes the Market Analyst before an event whose country and name match the `alerts.calendar.*` settings.

## Market shocks

`runtime/jobs/market-shock.ts` compares the funds of the setting `alerts.market_shock.thresholds` (SPY 2%, TLT 1.5% by default) with the previous close at each hour of the session and wakes the Market Analyst. A missing price never counts as "no move": it is written in the inbox.

## Known limits and checks

Holidays count as open days; prices and news are polled, not streamed (#85). No automated test calls a real vendor. After a change to an adapter, on a running account: the read `extractors` has no `last_error`, a known macro event has its official time, and the first hourly bar of a US session starts at 14:30 UTC in winter (13:30 in summer).
