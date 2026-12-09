# Alpaca as data vendor

**Alpaca official sources research verified on 2026-10-31.** This sheet concerns Alpaca as a data source, separate from Trading API use for accounts, positions and orders. Plans, entitlements and commercial terms may change: they must be verified before each production use.

## Operational summary

Alpaca can be a direct adapter of our `MarketDataProvider` for equities, crypto, options, news and corporate actions. It is not, however, a universal source:

- the Basic plan for equities is IEX-only, so it does not automatically represent the full US market;
- the options `indicative` feed is not equivalent to OPRA: quotes are derived and indicative trades are delayed;
- fundamentals are not documented, in the consulted sources, as a dedicated API product equivalent to a fundamentals provider;
- corporate actions may arrive or become available with delay;
- the official support page consulted states that Alpaca API data cannot be redistributed.

For the project: Alpaca is suitable as internal/paper-trading source and as candidate adapter for decision data, but feed, freshness, entitlement and licensing policy must remain in our code.

## Capabilities and endpoints

| Capability | Documented access | Adapter notes |
|---|---|---|
| Historical equities | REST Market Data API, stock bars/trades/quotes/snapshots | Historical equities documented since 2016; feed must be chosen explicitly. |
| Real-time equities | WebSocket stock stream | Basic: IEX; Algo Trader Plus: SIP access per plan. Do not assume market-wide coverage from credential possession. |
| Historical/real-time crypto | REST and WebSocket crypto | Historical crypto is the exception indicated to the general authentication rule. |
| Historical options | `GET https://data.alpaca.markets/v1beta1/options/bars` and trade/quote/snapshot/chain endpoints | Historical coverage indicated from February 2024. |
| Real-time options | `wss://stream.data.alpaca.markets/v1beta1/{feed}` | `indicative` or `opra` feed; OPRA requires entitlement. Documented MessagePack protocol. |
| News | `GET https://data.alpaca.markets/v1beta1/news` and WebSocket news | Symbol/interval filters, pagination and optional full content. Historical date 2015 appears in older documentation and must not be treated as current guarantee. |
| Corporate actions | REST corporate actions and SSE stream | Documented actions: dividends, splits, mergers, spin-offs, rights and removals. Alpaca does not guarantee creation/availability timing. |
| Fundamentals | No dedicated API product clearly identified in consulted sources | Do not use Alpaca as sole fundamentals adapter without further verification or a complementary source. |

Official sources:

- [About Market Data API](https://docs.alpaca.markets/docs/about-market-data-api)
- [Getting Started with Alpaca Market Data](https://docs.alpaca.markets/docs/getting-started-with-alpaca-market-data)
- [Historical Option Data](https://docs.alpaca.markets/us/docs/historical-option-data)
- [Real-time Option Data](https://docs.alpaca.markets/us/docs/real-time-option-data)
- [Historical News Data](https://docs.alpaca.markets/us/docs/historical-news-data)
- [Real-time News](https://docs.alpaca.markets/us/docs/streaming-real-time-news)
- [Corporate actions reference](https://docs.alpaca.markets/us/reference/corporateactions-1)
- [Corporate Actions SSE changelog](https://docs.alpaca.markets/us/v1.1/changelog/2026-07-20-corporate-actions-b7b8e98)

## Plans, feeds and limits

The official Market Data page consulted reports, as values to re-verify before use:

| Plan | Equities | WebSocket equities | History/API | Options |
|---|---|---:|---:|---|
| Basic | real-time IEX | 30 symbols | since 2016; recent SIP history limited to the last 15 minutes | indicative |
| Algo Trader Plus | SIP according to entitlement | unlimited symbols | 10,000 calls/min; no recent SIP limitation indicated | OPRA; WebSocket 1,000 quotes |

Values reported by the same documentation: Basic 200 calls/min and Algo Trader Plus 10,000 calls/min for historical APIs; options WebSocket 200 quotes on Basic and 1,000 quotes on Algo Trader Plus. The Broker API has its own limits and may have custom limits per correspondent: [Broker API rate limits](https://docs.alpaca.markets/us/docs/broker-api-rate-limits).

The feed must not be implicit. Our adapter should make `iex`, `sip` or `delayed_sip` explicit and record the feed in the provenance. Without SIP entitlement, SIP historical queries must respect the documented minimum delay; streams not included in the plan may fail at authentication. Limits on simultaneous connections are also documented.

## Licensing and redistribution

The official page [Can I redistribute Alpaca API data via my platform?](https://alpaca.markets/support/redistribute-alpaca-api), dated November 2022, answers that Alpaca API data cannot be redistributed. A multi-user or public dashboard/data product must therefore not be designed assuming the individual plan grants that right. For redistribution, display to customers or commercial use, a written verification with Alpaca and the obligations of the underlying providers/markets are required.

## SDK and architectural consequences

Alpaca documents SDKs for [Python](https://alpaca.markets/sdks/python/), Go, Node.js and C#/.NET on the [SDKs and Tools](https://docs.alpaca.markets/docs/sdks-and-tools) page. Parity between SDKs, recent endpoints, feeds and protocols is not automatic: corporate-action SSE and options MessagePack must be verified in the chosen SDK version.

The future direct Alpaca module should therefore:

1. implement the internal contract, not expose `alpaca-py` to the agents;
2. separate equities, news, corporate actions and options as internal capabilities;
3. make feed, plan/entitlement and collection timestamps explicit;
4. fail readably when the feed is not authorized or freshness is insufficient;
5. keep provenance and raw payload in storage;
6. not offer redistribution without an explicit decision/license.

## Proposed decision

Use Alpaca as a direct adapter complementary to `OpenBBProvider`, starting with historical/real-time equities and news only after defining the internal contracts and the freshness policy. Keep corporate actions as an event source with potential delay. Do not treat Alpaca as a primary fundamentals source nor as an automatically redistributable source.
