# Data acquisition

How data goes from a vendor to the database and to whoever reads it (issues #18 and #27). Which vendor serves
what, with keys, limits and gaps, is in the generated [data-matrix.md](data-matrix.md).

## The path

```text
vendor -> adapter (data/providers/) -> DataCache (data/cache.py) -> office.db -> agents, cockpit
              ^                             ^
   contract: data/contracts.py    who calls: DataRefreshJob, NewsIngestionJob, or a reader
                                             that finds the data too old
```

The Runtime of each account is the only process that writes its database.

## When

| Data | Who fetches | When |
|---|---|---|
| Daily prices | `DataRefreshJob` | every bar timeframe (1 h by default) for held tickers or near a level, up to 4x slower otherwise or while the market is closed |
| Intraday prices | the reader (alerts, agents, chart) | when one bar has passed since the last fetch |
| News | `NewsIngestionJob` | every `news.interval_minutes` |
| Everything else | `DataRefreshJob` | fixed interval per kind (`BASE_INTERVALS` in `data/adaptive.py`) |

Tickers are the watchlist, the positions in the latest portfolio snapshot and the open trades. The session comes
from the `schedule` settings; times are stored in UTC.

## What is asked, and duplicates

- **Prices, first fill:** two years of daily bars, 90 days of hourly bars, less for shorter bars (Yahoo limits).
  A database with a shorter history is filled backwards by itself.
- **Prices, later:** from the fifth-last stored bar to now. The overlap completes the bar that was open and
  reveals a restatement (stock split): then the whole window is fetched again and replaces the stored one.
- **News:** from the last successful fetch, at least 24 hours and at most 7 days back.
- **Other kinds:** the vendors return the current state or a fixed window, so there is no range to narrow.

| Table | A row is the same when |
|---|---|
| `prices_ohlcv` | same symbol, time and interval |
| `news` | same URL |
| `insider` | same symbol, date, source and content |
| `earnings` | same symbol, date and source; an answer with a new upcoming date replaces the upcoming ones |
| `macro_series` | same series and date |
| `econ_calendar` | same event, country and time |
| `calendar_events` | same event, time and ticker |
| `fundamentals` | same symbol, source and content as the last one: only `fetched_at` moves |
| `ratios`, `ratings` | never: each fetch is a dated photo, and readers take the latest |

## Financial statements

`data/providers/openbb_statements.py` asks for the income statement, balance sheet and cash flow of 5 years and 8
quarters (5 with Yahoo) and stores every line in the `fundamentals` table. The `financials` tool shows about 20 key lines of
3 years and 5 quarters, with the same names for both vendors, plus the free cash flow (`data/statement_summary.py`).

- The six calls are all or nothing: if one fails, the last complete answer stays, marked `stale`.
- A value the company did not report is `null`; a statement the vendor does not have is the text `missing: ...`.
- A foreign company may have annual statements only at the SEC, or none: the answer names the setting to change.
- OpenBB fills some lines of the SEC statements by itself, zeros included. We blank them: only what the company reported
  is shown (a fourth quarter is the year minus the first nine months, because companies do not file it).
- The SEC answers for an ETF as it does for a failure, so the type is read from Yahoo's profile: a fund is stored as
  `not_applicable`. If the type cannot be read either, it stays an error.

## Economic calendar

One contract, `EconomicEvent` (`data/economic_calendar.py`), and one parser per vendor (`data/providers/calendar_vendors.py`).
`data.vendor.macro_calendar` lists the vendors to ask; their answers become one calendar. The pattern is
[ADR 0011](adr/0011-one-contract-per-data-feature.md).

| Vendor | What it gives | Key |
|---|---|---|
| `nasdaq` | events of many countries with forecast and figures, next 7 days; at times it refuses requests | none |
| `fred` | dates of CPI, jobs, PPI and retail sales, next 45 days, once FRED has planned them | none |
| `bea` | official times of GDP, PCE and trade balance, next 45 days | none |
| `federal_reserve` | official times of FOMC decisions, press conferences and minutes, next 45 days | none |
| `fmp`, `tradingeconomics` | events with importance, forecast and figures | paid or registered |

- Nasdaq gives New York time under the name `gmt` (zone in `data/vendor_times.py`), and the day after the release (its parser). OpenBB does not ask
  Nasdaq for weekends, so events of a Friday may be missing there.
- A release known only by its date is left out, and removed from the database, when another vendor describes it in full.
- A release the same source moves to another day replaces the old date.
- A vendor that fails is logged and skipped. No event at all plus a failure is an error, never "nothing planned".
- The BLS calendar is not read: its site forbids automated programs.

`MacroAlertJob` wakes the Market Analyst 30 minutes before an event (`alerts.calendar.*` settings) when the country and a
whole word of the name match, and the importance is high enough if the vendor rates its events; the keyless ones do not.
Figures published at the same minute are one run; past events are skipped.

## Market shocks

`MarketShockJob` (`runtime/alert_jobs.py`) compares SPY and TLT with the previous close at every hour of the session and
wakes the Market Analyst from the move set in `MARKET_SHOCK_THRESHOLDS` (`config/defaults.py`). Each fund wakes it once a
day, and once more if the move doubles. If the vendor skips the previous daily close, the last hourly bar of that session
takes its place. A missing or old price never counts as "no move": it is logged and, once a day per
fund, written in the inbox. On a holiday the broker's clock says that no price is due.

## Errors, crashes, old data

- An answer is stored in one transaction: a crash leaves either all of it or nothing, and the item is due again at restart.
- A failed fetch keeps the old rows, marked `stale`, and the reader gets them marked. With nothing stored, the error reaches the reader.
- The macro basket goes on when one series or all the FX rates fail: only the series that did not answer are marked `stale`.
- An empty answer over data we already have counts as a failure, so the old rows come back marked `stale`; with nothing
  stored it means "no data". News and earnings are the exception: no news this week is a normal answer.
- A failing item waits its normal interval. A rate limit pauses that kind for 1 minute, doubling up to 1 hour, also across restarts.
- `GET /v1/read/extractors` shows last success, next fetch, last error, pause and tickers without data for each kind;
  `news_sources` shows the last success and error of each news source.

Known limits: Yahoo intraday times are read as New York time, right for US listings only (#84); holidays count as open days; an earnings date moved past the next two weeks stays stored until
the new date enters them; prices and news are polled.

## Checking the real vendors

Opt-in, read-only, on a temporary database, without orders.

1. Keyless vendors: `uv run pytest -m integration tests/integration/test_data_vendors.py -q`.
2. On a running account, after an update: `GET /v1/read/extractors` has no `last_error`, and `missing` is empty.
3. Refresh prices twice: the row count per ticker and interval grows only by the new bars.
4. Alpaca news: each source shows status `ok` and a recent `last_fetch_ts`; after a stop of some hours the articles of the gap appear.
5. Macro calendar: compare one known event with its official time (CPI comes out at 8:30 New York, 13:30 UTC in winter).
   `test_nasdaq_and_the_official_calendars_agree_on_the_day` compares Nasdaq with BEA and the Federal Reserve when it answers.
   Read the event names too, and tune the keywords: "Fed" also matches every speech with "Fed" in the title.
6. Hourly bars: the first one of a US session starts at 14:30 UTC in winter, 13:30 in summer.
7. Market shock: during a session, `SELECT payload FROM events WHERE type='job.ran' AND subject='job:alert_market'` shows
   a run at 10:30, 11:30 … 15:30 and 16:00 New York, and the inbox has no "Market shock check … not possible".
   `prices_ohlcv` has SPY and TLT bars at `1h` and `1d`, and their previous close matches the official one.
8. With a FRED key: `macro_series` rows have `source = openbb:fred`.

## Streams: what Alpaca offers (for issue #85)

- **News:** `NewsDataStream` sends every article as published (to confirm on our plan). The SDK reconnects by itself
  but does not send again what was missed: a poll must fill the gap.
- **Prices:** `alpaca-py` 0.44 has `StockDataStream` with trades, quotes, minute, updated and daily bars. The free Basic plan
  sends the IEX exchange only, for 30 symbols; the whole market (SIP) needs the paid plan. IEX volume is a small part of
  the total, so its bars must not be mixed with the Yahoo ones used by indicators and volume alerts.
