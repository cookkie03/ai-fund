---
title: "Microsoft Qlib — assessment for the quantitative engine"
type: research
status: active
area: software
created: 2026-11-02
updated: 2026-11-02
---

# Microsoft Qlib — assessment for the quantitative engine

**Document status:** research on official upstream sources verified on 2026-11-02. The recommendation is a technical proposal for the quantitative engine; it is neither a closed decision nor an implementation. Upstream versions and dependencies must be re-verified before adoption.

## 1. Short answer

Qlib is a Microsoft open-source framework for AI-driven quantitative research and the transition from research to production. It covers data, feature engineering, datasets, models, workflows, backtests, portfolio analysis and serving. The repository declares the MIT license and the last official GitHub release consulted is **v0.9.8**, non-prerelease, published on October 8, 2026. [Repository README](https://github.com/microsoft/qlib#readme-ov-file), [LICENSE](https://github.com/microsoft/qlib/blob/main/LICENSE), [release v0.9.8](https://github.com/microsoft/qlib/releases/tag/v0.9.8)

**Recommendation:** do not adopt Qlib as data layer or application contract of the trading-agent. Evaluate it as an **optional engine behind our own quantitative research module**, reusing patterns and, only after an integration trial, the parts needed for feature/dataset/model/backtest. The provider seam, `PriceBar`, SQLite provenance and state contracts must remain ours.

## 2. What upstream offers

### Data layer

The Qlib data layer separates data download/conversion, native storage, loader, `DataHandler` and `Dataset`. The documentation describes the path: raw data converted into the `.bin` format; expression engine and loader to build features; processor inside a data handler; dataset to prepare the model input. [Data Layer](https://qlib.readthedocs.io/en/latest/component/data.html), [get data](https://qlib.readthedocs.io/en/latest/start/getdata.html), [`qlib/data` repository](https://github.com/microsoft/qlib/tree/main/qlib/data)

Local offline modes and online modes via data server, caching, file layout, CSV/Parquet conversions and health checks are documented. The README also points out that the public example dataset is currently obtained from a community source because the official dataset is temporarily disabled: this is an operational cost and must not be confused with a guarantee of data availability. [README, Data Preparation](https://github.com/microsoft/qlib#data-preparation), [README, Offline and Online Mode](https://github.com/microsoft/qlib#offline-mode-and-online-mode), [data docs](https://qlib.readthedocs.io/en/latest/component/data.html)

The upstream code of [`DataHandler`](https://github.com/microsoft/qlib/blob/main/qlib/data/dataset/handler.py) builds/fetches tabular data and supports selection of indices/columns and time windows. `DataHandlerLP` separates raw, inference and learning data and applies `shared_processors`, `infer_processors` and `learn_processors`; processors can be fit on historical data and reused on new data. [DataHandlerLP docs](https://qlib.readthedocs.io/en/latest/component/data.html#data-handler)

Qlib also has a file-based point-in-time (PIT) implementation for annual/quarterly fundamental factors: it keeps publication date, reporting period, value and pointers/indexes for historical lookup. The documentation states that PIT computation is functional but not yet performance-optimized. [PIT docs](https://qlib.readthedocs.io/en/latest/advanced/PIT.html), [PIT implementation path](https://github.com/microsoft/qlib/tree/main/qlib/contrib/data/pit)

### Feature engineering

Features can derive from provider fields like `$open`, `$high`, `$low`, `$close` and from expression operators; the documentation links the operator implementation to [`qlib/data/ops.py`](https://github.com/microsoft/qlib/blob/main/qlib/data/ops.py). Qlib offers predefined handlers like `Alpha158` in [`qlib.contrib.data.handler`](https://github.com/microsoft/qlib/blob/main/qlib/contrib/data/handler.py), configurable with intervals, instruments, features, labels and filters. [Feature/data docs](https://qlib.readthedocs.io/en/latest/component/data.html#feature), [Alpha158 docs](https://qlib.readthedocs.io/en/latest/component/data.html#data-handler)

Reusable pattern: separate raw data, shared transformations, inference transformations and training transformations; make time intervals and the fit window explicit. This aligns with the local need for deterministic capabilities, but does not authorize importing pandas/DataFrame directly into the domain.

### Model and workflow

The upstream model contract is minimal: [`BaseModel`](https://github.com/microsoft/qlib/blob/main/qlib/model/base.py) requires `predict`; [`Model`] adds `fit(dataset, reweighter)` and `predict(dataset, segment="test")`; `ModelFT` adds fine-tuning. The normal cycle is instantiate → fit → predict, with the possibility of loading and fine-tuning a model. [Model docs](https://qlib.readthedocs.io/en/latest/component/model.html)

The official workflow composes **Data → Model → Evaluation → Tracking**. YAML and Python can assemble components; the `task` section groups `model`, `dataset` and `record`. `Recorder`/record templates save metrics and artifacts of training, prediction and evaluation; `SignalRecord` and `PortAnaRecord` are official examples. [Workflow docs](https://qlib.readthedocs.io/en/latest/component/workflow.html), [Recorder docs](https://qlib.readthedocs.io/en/latest/component/recorder.html), [workflow source](https://github.com/microsoft/qlib/tree/main/qlib/workflow), [record templates](https://github.com/microsoft/qlib/blob/main/qlib/workflow/record_temp.py)

Qlib includes benchmark implementations for LightGBM, XGBoost, CatBoost, MLP, LSTM/GRU, attention/graph/Transformer and other models, plus RL examples for order execution. These are capabilities available upstream, not a reason to expose the model catalog directly to local agents. [README, Framework](https://github.com/microsoft/qlib#framework-of-qlib), [model package](https://github.com/microsoft/qlib/tree/main/qlib/contrib/model), [RL docs](https://qlib.readthedocs.io/en/latest/component/rl/quickstart.html)

## 3. Comparison with local contracts

| trading-agent contract | Qlib | Assessment |
|---|---|---|
| `MarketDataProvider` / provider seam | Loader, provider URI, data server and conversion to Qlib storage | **Compatible only as adapter:** Qlib must not become the seam. An adapter must translate the result into the local contract. [Local interface](/home/luca/trading-agent/data/interface.py), [Qlib data docs](https://qlib.readthedocs.io/en/latest/component/data.html) |
| Normalized `PriceBar`, UTC, `Decimal`, `source`, `collected_at`, `raw_payload` | Tabular/pandas features and `.bin` storage; data are typically numeric and model-oriented | **Not equivalent:** Qlib does not replace the local observation and provenance model. Conversion must be explicit and must not lose source, timestamp, payload or required precision. [Local model](/home/luca/trading-agent/data/models.py), [Qlib data docs](https://qlib.readthedocs.io/en/latest/component/data.html) |
| SQLite as first hub, dedup/provenance | Caching, file storage, online data server, Recorder/MLflow and configurable backends | **Complementary, not a substitute:** we persist acquisition and provenance in the local DB; Qlib can consume an export/adapter and record research artifacts separately. [Local architecture](/home/luca/trading-agent/docs/architecture.md), [Qlib workflow](https://qlib.readthedocs.io/en/latest/component/workflow.html) |
| Deterministic capabilities | Processor, expression engine, dataset split and configurable workflow | **Reusable pattern:** pure/versioned features and transformations behind our own capabilities. Do not expose Qlib dynamic configuration as an agent API. [Data docs](https://qlib.readthedocs.io/en/latest/component/data.html), [local strategy state](/home/luca/trading-agent/analysis/strategy_state.py) |
| `StrategyProfile` / `StrategyDefinition` | Model/dataset/strategy configuration and YAML tasks | **Necessary boundary:** Qlib configures the engine; the local strategy profile remains the source of identity, timeframe, direction and parameters. [Local strategy state](/home/luca/trading-agent/analysis/strategy_state.py), [workflow docs](https://qlib.readthedocs.io/en/latest/component/workflow.html) |
| `ResearchState`, `InvestmentState`, `TradeIntent` | Dataset/model/prediction/backtest outputs and recorder artifacts | **Not substitutes:** Qlib produces quantitative evidence; it does not define the structured thesis, the risk gate, the trade intent or the deterministic execution of the trading-agent. Local source: `../../wiki/system/investment/state-schemas.md`; [Qlib record templates](https://github.com/microsoft/qlib/blob/main/qlib/workflow/record_temp.py) |

The link in the `State schema wiki` row is intentionally to be replaced with the wiki publication link if the vault is published: the current normative source is `../../wiki/system/investment/state-schemas.md`, not a repository file.

## 4. Adoption costs

1. **Dependencies and runtime surface.** The upstream `pyproject.toml` requires, besides numpy/pandas/PyYAML, MLflow, Redis, MongoDB client, LightGBM, gym, CVXPY, joblib, matplotlib/Jupyter, PyArrow, pydantic-settings and other packages; separate extras add PyTorch/Tianshou, Plotly and development tools. [Upstream `pyproject.toml`](https://github.com/microsoft/qlib/blob/main/pyproject.toml)
2. **Data engineering.** Data are not simply OHLCV on input: conversion into the Qlib format, provider URI/layout and, for PIT, dedicated collectors and files/indexes are required. [Data preparation](https://qlib.readthedocs.io/en/latest/start/getdata.html), [PIT](https://qlib.readthedocs.io/en/latest/advanced/PIT.html)
3. **Operability.** Workflows, Recorder and artifact storage introduce a second lifecycle for experiments, metrics and models. It is useful for reproducible research, but it duplicates the role of our SQLite if used as primary persistence. [Workflow](https://qlib.readthedocs.io/en/latest/component/workflow.html), [Recorder](https://qlib.readthedocs.io/en/latest/component/recorder.html)
4. **Domain compatibility.** Qlib is oriented toward tabular/time-series datasets and quantitative research; adaptation to `Decimal`, per-bar provenance, nested state contracts and TradeIntent requires boundary code and dedicated tests. [DataHandler source](https://github.com/microsoft/qlib/blob/main/qlib/data/dataset/handler.py), [Model source](https://github.com/microsoft/qlib/blob/main/qlib/model/base.py)

## 5. Patterns to reuse and anti-patterns

### Reuse

- **Staged DataHandler:** raw → infer → learn with processors fit only on the allowed period; it is a good pattern for preventing leakage. [handler.py](https://github.com/microsoft/qlib/blob/main/qlib/data/dataset/handler.py)
- **Datasets named by time segments** and rolling/time-series windows, to be translated into deterministic local capabilities. [Dataset source](https://github.com/microsoft/qlib/blob/main/qlib/data/dataset/__init__.py)
- **Workflow with artifacts and metrics:** keep configuration, model, predictions, reports and backtests as versioned evidence. [workflow docs](https://qlib.readthedocs.io/en/latest/component/workflow.html), [record_temp.py](https://github.com/microsoft/qlib/blob/main/qlib/workflow/record_temp.py)
- **PIT for revisable data**, when the project introduces fundamentals or other data with a publication date. [PIT docs](https://qlib.readthedocs.io/en/latest/advanced/PIT.html)

### Avoid

- Using Qlib as an implicit provider or letting `provider_uri`, loader and conversion become the core contract: it violates the provider seam and hides the provenance. [Qlib data docs](https://qlib.readthedocs.io/en/latest/component/data.html), [local interface](/home/luca/trading-agent/data/interface.py)
- Passing DataFrame/Qlib objects through agents, `InvestmentState` or `TradeIntent`: agents must receive normalized capabilities and results, not the framework. [Qlib model docs](https://qlib.readthedocs.io/en/latest/component/model.html), [local architecture](/home/luca/trading-agent/docs/architecture.md)
- Confusing `SignalRecord`/`PortAnaRecord` with an order audit or a risk gate: they are research/backtest records, not the local execution contract. [record_temp.py](https://github.com/microsoft/qlib/blob/main/qlib/workflow/record_temp.py)
- Importing the whole stack just to get indicators or simple backtests: first use the local pure capabilities; Qlib should be evaluated only for the incremental value of dataset/model/workflow.

## 6. Prudent estimate of avoidable code

This is an **internal estimate**, not a metric declared by Qlib and not a promise of savings:

- **Code removable today: 0 lines.** The repository does not yet have a local equivalent of Qlib's model/workflow/backtest; adopting Qlib therefore does not allow deleting already written code without first implementing and comparing an integration.
- **Future order of magnitude: about 150–300 lines** of local plumbing potentially avoidable for feature/dataset/model/backtest, if Qlib proved to cover those requirements without losing local contracts. The estimate is based on the future surface planned by the plan and on the responsibilities documented in `DataHandler`/`Dataset`, `Workflow` and `Recorder`, not on an upstream promise nor on a cosmetic reduction.
- **Cost to subtract: about 100–200 lines** for adapter, configuration, data conversion, result serialization and compatibility tests would still be necessary; these are also internal estimates, not upstream counts. The net balance is therefore uncertain and could be zero or negative for an MVP that uses only indicators and simple backtests.

The decision must therefore not be based on the number of lines saved, but on the verified incremental value of dataset/model/workflow compared with local capabilities.

## 7. Proposed decision

**Status: proposal, not implemented.** Keep Qlib out of the MVP path provider → normalization → SQLite → deterministic capabilities. Eventually prepare an internal `quantitative research` module with an experimental Qlib adapter that:

- receives data from our contract or from an explicit, versioned export;
- produces serializable results with strategy identifier, interval, feature/model version, period and provenance;
- does not modify `PriceBar`, `MarketDataProvider`, SQLite, `StrategyProfile`, `ResearchState`, `InvestmentState` or `TradeIntent`;
- is evaluated with benchmarks of installation, data conversion, reproducibility, leakage/PIT, latency and backtest quality against local capabilities.

The MIT license is generally compatible with study and reuse, but any copied code must preserve copyright/license notices and the license of dependencies and data must be verified: the repository license does not grant rights on external datasets/providers. [Qlib LICENSE](https://github.com/microsoft/qlib/blob/main/LICENSE), [Qlib README data preparation](https://github.com/microsoft/qlib#data-preparation), [Qlib pyproject](https://github.com/microsoft/qlib/blob/main/pyproject.toml)

## Official sources consulted

- [Qlib GitHub repository](https://github.com/microsoft/qlib)
- [Qlib latest release v0.9.8](https://github.com/microsoft/qlib/releases/tag/v0.9.8)
- [Qlib README](https://github.com/microsoft/qlib#readme-ov-file)
- [Qlib documentation](https://qlib.readthedocs.io/en/latest/)
- [Data component docs](https://qlib.readthedocs.io/en/latest/component/data.html)
- [Workflow component docs](https://qlib.readthedocs.io/en/latest/component/workflow.html)
- [Model component docs](https://qlib.readthedocs.io/en/latest/component/model.html)
- [Point-in-time docs](https://qlib.readthedocs.io/en/latest/advanced/PIT.html)
- [Qlib `pyproject.toml`](https://github.com/microsoft/qlib/blob/main/pyproject.toml)
- [Qlib `DataHandler`](https://github.com/microsoft/qlib/blob/main/qlib/data/dataset/handler.py)
- [Qlib `Model`](https://github.com/microsoft/qlib/blob/main/qlib/model/base.py)
- [Qlib record templates](https://github.com/microsoft/qlib/blob/main/qlib/workflow/record_temp.py)
