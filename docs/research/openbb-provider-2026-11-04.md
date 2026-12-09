# OpenBB and data providers — 2026-11-04

## Research results

- OpenBB ODP is an open-source toolkit for integrating proprietary, licensed and public sources; it includes a Python interface. It does not necessarily coincide with the original data source. Source: [OpenBB ODP](https://docs.openbb.co/odp).
- In version 4, each source/provider is an independent extension; `openbb-yfinance` is the Yahoo Finance connector. Source conditions, coverage and quality must be evaluated separately. Source: [OpenBB v4 provider](https://docs.openbb.co/odp/v4/python/extensions/providers).
- Version 5 documentation lists `openbb-yfinance` among providers not included and specifies that the latest v4 versions require `openbb-core` 1.x, incompatible with core 2.x. Do not therefore assume that a v5 update preserves this integration. Source: [OpenBB v5 provider](https://docs.openbb.co/odp/python/extensions/providers).
- Provider selection does not demonstrate automatic fallback in case of error or stale data: define and verify such policy separately. Source: [OpenBB v5 preferences and defaults](https://docs.openbb.co/odp/python/user-guide/preferences-and-defaults).

## Status

The project declares `openbb>=4,<5` as an optional extra and `yfinance` as a direct dependency (`pyproject.toml`); the `OpenBBProvider` adapter and the ingestion script use `yfinance` as default provider. This describes configuration and code, not a live verification of availability, quality, license or service operation. OpenBB as main data path does not imply Yahoo is excluded as an underlying source.
