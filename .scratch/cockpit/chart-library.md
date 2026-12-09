# Terminal chart library (research of 2026-11-20)

## Proposed decision

- **Engine: `lightweight-charts` v5.3** (TradingView, Apache-2.0). It is the only TradingView product allowed in a personal self-hosted app. Keep `attributionLogo` active (or NOTICE + link to tradingview.com).
- **Drawings: `deepentropy/lightweight-charts-drawing`** (MIT, 86 tools, `DrawingManager` with add/update/remove/get, `exportJSON`/`importJSON`, events). Points are `{time, price}`: the drawing JSON is also the persistence format in the Runtime and what agents read and write. Simple horizontal lines can use native price lines.
- **Indicators: calculated in the Runtime**, with the same definition used by agent tools (`IndicatorsInput`), and drawn as native series in v5 panes. This way the agent and Luca see the same values. Reserve for indicators not present in the Runtime: the 117 standards of `deepentropy/lightweight-charts-indicators` (MIT), never the "community" ports.
- **Typed `ChartState` adapter** (`symbol`, `timeframe`, `indicators[]`, `drawings[]`, `notes[]`) as the single source of truth shared by UI and Runtime: the chart is only a view, libraries remain replaceable.
- **Plan B: KLineChart** (Apache-2.0, 27 indicators and 16 overlays integrated, create/get API), fewer tools and less TradingView look.

## Excluded

- **TradingView Advanced Charts / Trading Platform**: would have 100+ indicators, 110+ drawings and a complete API, but TradingView does not grant them "for personal use, hobbies, studies, or testing", only to companies for public web projects ([FAQ](https://www.tradingview.com/free-charting-libraries/), verified).
- react-financial-charts, trading-vue-js, NightVision, technicalindicators: stalled or abandoned.
- Order book: out of scope.

## Risks

- deepentropy packages are young (pre-1.0, an API break between 0.1 and 0.2): pin versions and cover with tests behind the adapter.
- MPL-2.0 for `difurious/line-tools-core` (discarded as primary choice).

## Verified sources (GitHub API, 2026-11-20)

| Repo | Stars | License | Last push |
|---|---|---|---|
| tradingview/lightweight-charts | 17.919 | Apache-2.0 | 2026-11-18 |
| deepentropy/lightweight-charts-drawing | 157 | MIT | 2026-11-19 |
| deepentropy/lightweight-charts-indicators | 345 | MIT | 2026-11-18 |
| klinecharts/KLineChart | 4.319 | Apache-2.0 | 2026-11-16 |
