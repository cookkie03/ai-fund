# Yahoo Finance — removal note (direct adapter)

Status: superseded on 2026-12-06. The direct `YahooFinanceProvider` adapter has been removed: `yfinance` is now reached exclusively through OpenBB (see `data.providers.openbb.OpenBBProvider` and `data.openbb_gateway.OpenBBGateway`). OpenBB is the project's single data layer; no duplicate direct adapters exist.

This page is kept only as historical reference of the first MVP data flow (2026-10-31). The behavior described here (historical OHLCV, `start` included / `end` excluded, dates with timezone, UTC timestamps, `Decimal` values, `auto_adjust=False`, `actions=False`) is now delivered by OpenBB with the `yfinance` vendor.

## Limits

Yahoo Finance/yfinance is a project not affiliated with Yahoo and use of the Yahoo Finance APIs is intended for personal use. Before using it as a production source, license, stability, rate limit, freshness and permitted persistence must be verified. These verifications are now done on the OpenBB `yfinance` vendor.

## Official sources consulted

- [yfinance quick start](https://ranaroussi.github.io/yfinance/)
- [yfinance historical data reference](https://ranaroussi.github.io/yfinance/reference/yfinance.functions.html)
- [yfinance stock reference](https://ranaroussi.github.io/yfinance/reference/yfinance.stock.html)
- [yfinance repository README](https://github.com/ranaroussi/yfinance/blob/main/README.md)
