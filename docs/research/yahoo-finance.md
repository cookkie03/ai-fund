# Yahoo Finance — nota di rimozione (adapter diretto)

Stato: superato il 2026-12-06. L'adapter diretto `YahooFinanceProvider` è stato rimosso: `yfinance` è ora raggiunto esclusivamente attraverso OpenBB (vedi `data.providers.openbb.OpenBBProvider` e `data.openbb_gateway.OpenBBGateway`). OpenBB è il single data layer del progetto; non esistono adapter diretti duplicati.

Questa pagina è conservata solo come reference storica del primo flusso dati MVP (2026-10-31). Il comportamento descritto qui (OHLCV storico, `start` incluso / `end` escluso, date con timezone, timestamp in UTC, valori `Decimal`, `auto_adjust=False`, `actions=False`) è ora erogato da OpenBB con il vendor `yfinance`.

## Limiti

Yahoo Finance/yfinance è un progetto non affiliato a Yahoo e l'uso delle Yahoo Finance API è destinato all'uso personale. Prima di usarlo come fonte produttiva vanno verificate licenza, stabilità, rate limit, freshness e persistenza consentita. Tali verifiche vanno ora fatte sul vendor OpenBB `yfinance`.

## Fonti ufficiali consultate

- [yfinance quick start](https://ranaroussi.github.io/yfinance/)
- [yfinance historical data reference](https://ranaroussi.github.io/yfinance/reference/yfinance.functions.html)
- [yfinance stock reference](https://ranaroussi.github.io/yfinance/reference/yfinance.stock.html)
- [yfinance repository README](https://github.com/ranaroussi/yfinance/blob/main/README.md)
