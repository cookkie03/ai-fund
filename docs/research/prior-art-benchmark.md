---
title: Prior-art benchmark for quantitative and agent modules
status: research
updated: 2026-11-02
---

# Prior-art benchmark

**Status:** upstream research completed on 2026-11-02. This document records facts and proposals; it does not authorize adoption of external dependencies or code.

## Summary

| Repository | Useful pattern | Local boundary | Prudent estimate |
|---|---|---|---:|
| [TradingAgents](https://github.com/TauricResearch/TradingAgents) | multi-agent topology and shared state | `agents/` and `workflows/`; not data layer or execution | 100–250 future LOC |
| [Qlib](https://github.com/microsoft/qlib) | data → handler → processor → dataset, workflow and recorder | optional quantitative research adapter | 100–250 future LOC |
| [QuantLab](https://github.com/caalopezgo/quantlab) | pure features, point-in-time signals, risk override, next-open and frozen walk-forward | own capability/backtest, not source copy | 150–300 future LOC |
| [vectorbt](https://github.com/polakowo/vectorbt) | fast order/signal simulation, costs and metrics | benchmark adapter; separate canonical replay | 150–300 future LOC |

The estimates describe avoidable future code or unwritten plumbing, not lines removable from the current repository. They are not counted as savings on SQLite, provenance, normalized models, indicators or domain contracts: no repository replaces them without losing local requirements.

## Reproducible static comparison — 2026-11-02

Local baseline examined: `58358d403d18bc7af6a64ac6cf2ed2313779710f`. Static inspection of pinned upstream revisions; no external library was executed or installed and runtime parity was not demonstrated. **Verified net local LOC savings: 0**. The previous estimates concern only potentially avoidable future plumbing, not deleted code.

| Repository and revision | Comparison with the codebase | Constraint |
|---|---|---|
| [TradingAgents `c4544913`](https://github.com/TauricResearch/TradingAgents/blob/c4544913a14ed3df5f1ed7b9e8483270ce20682a/tradingagents/graph/setup.py#L53-L89) | The graph has roles conceptually similar to `workflows/langgraph_workflow.py`; the PM LLM does not replace `execution/risk.py` and the deterministic gate. | Apache-2.0; keep conditions and attribution in case of reuse. |
| [Qlib `54355232`](https://github.com/microsoft/qlib/blob/54355232463878d2eebb91fe0ee5fa7fa1f5976c/qlib/contrib/data/handler.py#L98-L153) | Features and dataset are not demonstrated equivalent to local `Decimal` indicators and outbox with provenance. | MIT; adapter, dependencies and equivalence tests entail additional costs. |
| [QuantLab `ccb93d85`](https://github.com/caalopezgo/quantlab/blob/ccb93d85c27c4506b1d042fe37bb48794b9b7fa9/quantlab/backtest/engine.py#L130-L203) | The backtest uses signals and next-open opening; equivalence with the local hourly cycle is not demonstrated. | No software license identified in the examined revision; do not copy without clarification. |
| [vectorbt `70da8fe7`](https://github.com/polakowo/vectorbt/blob/70da8fe7c2a57948ca065ac362fc416bcf31458c/vectorbt/portfolio/base.py#L1624) | Vector simulation useful for future benchmark, not a verified substitute for paper execution, risk and provenance. | [Apache-2.0 with Commons Clause](https://github.com/polakowo/vectorbt/blob/70da8fe7c2a57948ca065ac362fc416bcf31458c/LICENSE.md#L1-L13); verify intended use. |

Timing, cost, warm-up, precision and provenance differences require golden tests on a common dataset before declaring equivalence or net savings. Do not add hypothetical scenarios to actually removed LOC.

## Reuse decisions

- **TradingAgents:** possibly reuse topology patterns after verifying upstream version and Apache-2.0 license. Agents receive local capabilities, not SDKs/providers.
- **Qlib:** keep `PriceBar`, provenance and SQLite as local contracts. Evaluate Qlib only behind an adapter, because upstream storage and dependencies are heavier than MVP scope.
- **QuantLab:** adopt as design reference the point-in-time cycle and risk engine veto. The repository does not expose a verified license in the revision; do not copy code without authorization.
- **vectorbt:** use it for research and vector benchmark (`from_orders`, `from_signals` or equivalent adapter). Do not use it as a substitute for event-driven replay: live/backtest parity, provenance and the Exchange Module cycle remain local responsibility. The upstream Apache-2.0 with Commons Clause license requires legal verification before distribution.

## Preserved local constraints

- MVP: US equities, USD-only, long-only, hourly trend-following as reasoning context.
- Central DB hub, replaceable adapters, deterministic calculations and LLM outside risk/execution.
- Official backtest and paper execution must share the application cycle; fast benchmarks are separate and declared.
- Every result must preserve dataset, timestamp, cost model, formula version and provenance.

## Next integration

Before introducing any prior-art dependency, implement a minimal local interface for quantitative research/backtesting and test it with a fake. Only a second real adapter justifies the seam; no vectorbt/Qlib adapter enters the core until a reproducible benchmark and a schema review exist.

## Sources

- [TradingAgents](https://github.com/TauricResearch/TradingAgents)
- [Qlib data](https://qlib.readthedocs.io/en/latest/component/data.html)
- [Qlib workflow](https://qlib.readthedocs.io/en/latest/component/workflow.html)
- [QuantLab architecture](https://github.com/caalopezgo/quantlab/blob/main/docs/ARCHITECTURE.md)
- [vectorbt Portfolio API](https://vectorbt.dev/api/portfolio/base/)
- [vectorbt low-level simulation](https://vectorbt.dev/api/portfolio/nb/)
- [vectorbt license](https://github.com/polakowo/vectorbt/blob/master/LICENSE.md)
