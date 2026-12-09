# Brief: ticker agents and ticker card

Confirmed by Luca on 2026-11-22.

## Source

June 2026 decision in wiki (`wiki/system/orchestration/parallelism-design.md`, "funnel architecture": screening → priority queue → per-ticker deep-dive → ticker card in DB) and "Single Ticker Agent" idea (`wiki/system/foundation/ideas-log.md`). November MVP spec (`.scratch/agent-mvp/spec.md`) had postponed it: today a single PM opens an Analysis cycle per ticker, with one chat per ticker and up to 3 cycles in parallel; `subagent` is only a generic read-only helper. Per-ticker state exists in partial form (`ticker_state`: per-agent analyses, suggestions, coefficients, draft, decision).

## Decisions

1. **Two management levels.** The **Portfolio Manager** works on the portfolio: compares proposals from all tickers with positions, cash, exposure and constraints, and decides (accepts, auto-defers, resizes, asks for more). The **Ticker Agent** works on a single title: orchestrates specialists (Market, Sentiment, Technical, Fundamental, Risk) in the ticker chat, writes thesis, coefficients and proposal in the card, and submits it to the PM. **The ticker proposes, the PM decides**; then deterministic Draft, sovereign Risk Gate, approval queue.
2. **Persistent ticker agent.** One identity per ticker in portfolio or under analysis (e.g. "NVDA Agent"), with its own chat and memory in the card; activates at each cycle and stays inactive between cycles. A single model configuration for all ticker agents.
3. **Ticker Card (investment state).** Always updated document per ticker that all agents refer to: title identity and context, portfolio context, each specialist analysis, thesis (pro and con, direction, conviction, catalysts, next check), operational proposal, risk verdict, decision history, lessons from past trades, Luca's notes. Each fact has author, date, reference date, confidence and status (active, stale, superseded): the card is a base, not an oracle. Fields from wiki template `wiki/system/investment/investment-state-template.md` (CORE first).
4. **UI: page `/ticker/:symbol`.** Ticker dossier reachable from everywhere (Terminal, Portfolio, Office, News). Office is redesigned to show the two-level structure: central team (PM and specialists) and ticker agent desk, with proposals awaiting PM.

## Out of scope for now

Deterministic universe screening and automatic priority queue (funnel subsequent layers, hooks to predict), per-ticker workspace with files and git, RAG on experiences.
