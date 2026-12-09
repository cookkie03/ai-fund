---
title: "OpenBB — multi-vendor assessment"
type: research
status: active
area: software
created: 2026-10-31
updated: 2026-10-31
---

# OpenBB — explanation and multi-vendor assessment

**Document status:** official research dated 2026-10-31; the recommendation is a technical proposal for the MVP, not a closed decision nor an implementation.

## 1. Short answer

OpenBB is not the data provider and does not automatically make our system vendor agnostic. It is an open-source platform/toolkit that installs and registers integrations toward external providers and presents their data via Python SDK, REST, MCP, CLI and distinct UI/product interfaces.

**Recommendation:** keep the vendor agnostic requirement and choose **hybrid, not OpenBB-first runtime**:

- use OpenBB as catalog/explorer and, only where convenient, as an internal adapter among the project's adapters;
- use direct adapters for broker, live quotes, capabilities with strict latency/freshness requirements and providers for which fine control, errors and costs are needed;
- expose to agents only our capabilities and our normalized models;
- treat selection/fallback as project policy, not delegate it to OpenBB.

This choice preserves OpenBB's utility without making its catalog, namespaces, dependencies or providers implicit part of the application contract.

## 2. First distinction: products, platform and provider

### Open Data Platform / SDK Platform

Official documentation describes ODP as an open-source data integration toolkit. ODP Python provides packages for SDK, REST and MCP; ODP CLI exposes terminal access; ODP Desktop administers Python environments and backend services. The official page presents Workspace and Excel as analyst-facing destinations, not as synonyms of the SDK runtime.

So the conceptual path is:

```text
our capability
  -> our OpenBB adapter (optional)
      -> OpenBB Platform / ODP
          -> provider's OpenBB adapter
              -> underlying provider API/service
```

OpenBB remains an additional software layer. The underlying provider determines availability, usage limits, data terms and often the API key.

### Aggregator versus underlying provider

OpenBB registers commands and provider packages. In V5, for example, `openbb-fred` exposes the `obb.fred` namespace and `openbb-cboe` exposes `obb.cboe`; the `provider=` parameter identifies the registered provider. This does not mean OpenBB owns or guarantees the data: the request reaches the external service and its rules remain applicable.

For our domain, provenance must therefore preserve at least:

- actual provider and, where applicable, OpenBB adapter;
- collection timestamp and reference date;
- parameters/range and observed quality/freshness;
- identifier/dedup key according to project contracts;
- terms/license applicable to the underlying source.

OpenBB normalization is useful as a starting point, but must not be assumed as the definitive domain model: our normalized model must protect agents, capabilities and persistence from provider and OpenBB changes.

## 3. Concrete example: request -> normalized data

Application request: `get_ohlcv_history(AAPL, 2025-01-01, 2025-01-31)`.

```text
MarketDataCapability.get_ohlcv_history(request)
  -> project policy: freshness, license, preferred/fallback provider
  -> OpenBBMarketDataAdapter (if chosen for this capability)
       -> obb.<provider>.<command>(symbol="AAPL", ...)
       -> underlying provider API
  or
  -> DirectMarketDataAdapter (broker, yfinance, Twelve Data, ...)
  -> mapping to our OhlcvBar + Provenance
  -> dedup/persistence in DB
  -> capability returns the project model
```

The agent must not know `obb.fred`, `obb.cboe`, `provider=...`, direct SDKs or API keys. If tomorrow the policy moves from OpenBB/FRED to a direct adapter, the wiring changes and not the agent's contract.

## 4. Coverage and normalization

OpenBB allows inspecting coverage of installed integration packages with `obb.coverage.providers`. Provider packages are installable and removable independently; after a change the documentation requires `openbb-build` or a Python restart to regenerate the client.

This is useful to catalog:

- which provider/packages are available in the environment;
- which commands they expose;
- which credentials are required;
- which capabilities can be candidates for a project capability.

This is not sufficient to declare production coverage: actual coverage depends on the provider, plan, key, period/market and operational limits. We must test response, completeness, timestamp, timezone, corporate actions and error semantics against our own fixtures.

## 5. License, plans, keys and costs

### OpenBB software

Official V5 FAQ indicates Apache-2.0 for the repository and V5 packages, with obligations to preserve notices and document changes. Historical V4 documentation indicates AGPL-3.0-only: the two eras must not be mixed nor V4 packages incompatible with V5 runtime used.

OpenBB software license does not grant rights on provider data. Each source maintains its own terms, redistribution limits and commercial conditions.

### Provider and credentials

V5 documentation shows provider-specific credentials, for example `FRED_API_KEY`, and supports session assignment, environment variables and `~/.openbb_platform/user_settings.json`. Installation does not eliminate the need for provider accounts or plans.

The project must not print or embed secrets. Configuration must remain in our config/adapter module; the DB must record provenance and metadata, not keys.

### OpenBB Workspace and costs

The official pricing page concerns Workspace and shows separate plans/products (Community, Lite, Pro and Snowflake). It is not proof of a price for ODP Python, nor does it make underlying providers free. For this assessment we do not assume a Workspace subscription: the candidate runtime is ODP Python/SDK, with costs to evaluate provider by provider.

## 6. Installation and dependencies

V5 documentation requires Python `>=3.10,<4` for documented packages. The `openbb-core` package provides runtime, `openbb` namespace, REST application and `openbb-build`, but does not provide data. Provider packages add integrations and dependencies; `openbb` is an umbrella distribution that installs runtime, listed providers and tooling.

Selective packages can be installed, for example `openbb-core openbb-cboe openbb-imf`, instead of the full umbrella. Some analytical extensions require separate installation. Documentation discourages mixing V4 and V5 packages and recommends a clean environment for migration.

**Architectural implication:** introducing OpenBB adds a dependency tree, client generation and version constraints. It must not be installed just because it appears in the catalog: first a concrete capability is needed for which its adapter truly reduces work or increases coverage.

## 7. Errors and fallback: what OpenBB does and does not do

Official documentation distinguishes, among others:

- `OpenBBError` and missing credentials;
- `EmptyDataError` for empty data;
- `UnauthorizedError` for provider authorization;
- input validation errors;
- unexpected exceptions.

In REST mapping these cases can become HTTP 400, 204, 502, 422 or 500. Warnings can be returned in the result (`result.warnings`) without being printed; debug mode can preserve full tracebacks.

The so-called V5 provider fallback **is not a resilient retry**: without an explicit provider, OpenBB chooses the first configured/admissible provider with the requested credentials (otherwise it follows the list/installation according to documented rules). If none is suitable, it reports `Provider fallback failed.` Documentation does not describe an automatic switch to another provider after a timeout, an empty response, a quality error or a rate limit error.

For the project, fallback must therefore reside in our adapter/orchestrator and distinguish at least:

1. provider not configured/not authorized;
2. provider temporarily unavailable or rate-limited;
3. empty but valid response;
4. invalid/incomplete/stale response;
5. non-retryable error or insufficient license.

OpenBB can be a strategy among candidates, not the final decision maker.

## 8. Versioning

V5 uses provider-specific namespaces like `obb.fred` and `obb.sec`, while V4 documentation uses shared namespaces per asset class like `obb.equity`. The two forms are not interchangeable. Moreover provider package, generated client and core must remain compatible.

Our adapter must therefore:

- pin versions in the lockfile when and if OpenBB is adopted;
- isolate OpenBB imports and namespace in a module;
- have contract tests against fake/fixture, without authenticated calls in offline tests;
- map OpenBB errors and models to our errors and models;
- allow removing OpenBB without rewriting capabilities and agents.

## 9. Comparison of the three strategies

| Strategy | Advantages | Costs/risks | Evaluation |
|---|---|---|---|
| **OpenBB behind our adapter** | Wide catalog, provider packages already integrated, one technical surface to explore | OpenBB dependencies and versioning; coverage/semantics not guaranteed; non-resilient fallback; double mapping | Good for selected batch/historical capabilities, after testing |
| **Direct SDKs behind our adapters** | Control over freshness, errors, rate limit, license and costs; targeted dependencies; more natural broker/live | More integration and maintenance work per provider | Necessary for broker, live/decision-critical and strict-requirement cases |
| **Hybrid** | Preserves OpenBB catalog and integrations where they give leverage, without imposing OpenBB on runtime | Requires a clear policy and two adapter families | Recommended choice for this MVP |

## 10. Proposed decision and next criteria

**Delegated proposal:** demote "OpenBB-first" from runtime rule to **OpenBB-first for cataloging and evaluation**, with runtime adoption per capability case by case.

A capability can choose OpenBB behind an adapter only if tests demonstrate a concrete advantage on coverage, integration time, quality or total cost. In any case ours remain:

- capability interface;
- normalized models and provenance;
- persistence, dedup and retention;
- freshness and fallback policy;
- error classification and observability;
- pinning/versioning and offline tests.

Before adding the OpenBB dependency to the project, evaluate a representative capability (for example fundamentals or a macro series) with a provider matrix that records: coverage, quality, freshness, license, keys, costs, rate limit, failure modes, dependencies and ease of removal. Live quotes and account data remain natural candidates for direct broker adapters according to wiki policy.

## Official sources consulted (2026-10-31)

- OpenBB ODP overview: <https://docs.openbb.co/odp>
- ODP Python V5 installation: <https://docs.openbb.co/odp/python/installation>
- Providers, namespaces, credentials and coverage: <https://docs.openbb.co/odp/python/extensions/providers>
- Settings and configuration: <https://docs.openbb.co/odp/python/settings>
- Warnings and errors: <https://docs.openbb.co/odp/python/user-guide/warnings-and-errors>
- Preferences, defaults and provider selection: <https://docs.openbb.co/odp/python/user-guide/preferences-and-defaults>
- V5 license and V4 distinction: <https://docs.openbb.co/odp/python/faqs/license>
- Workspace pricing: <https://openbb.co/pricing/>

## Research limits

- Official sources describe interfaces, packages and general rules; they do not substitute coverage tests on the chosen symbol/period/capability.
- No dependencies have been installed, keys configured or provider API calls made.
- Underlying provider prices and terms are not deducible from OpenBB documentation and must be verified on each provider's official websites before a runtime choice.
- This page is a proposal/research; it does not attest that OpenBB is present or working in the repository.
