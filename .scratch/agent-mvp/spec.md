---
title: Spec — MVP of the trading agent office
status: ready-for-agent
created: 2026-11-18
sources:
  - GLOSSARY.md
  - docs/adr/0001-two-level-risk.md
  - docs/adr/0002-own-code-not-openalice-fork.md
  - ../trading-agent-wiki/wiki/system/foundation/decision-log.md (lines 2026-11-18)
  - ../trading-agent-wiki/wiki/system/agents/agent-tools.md
---

# Spec — MVP of the trading agent office

## Problem Statement

Luca wants a system that analyzes US stocks and operates autonomously on a broker account, with a group of specialized agents reasoning like colleagues in a single office. The current prototype calls the Analysts once in sequence, uses fixed rules instead of LLMs, has no chat or messages, has no memory of decisions, and leaves orders and risk scattered. There is no single way to call the agents, nor a complete record of what they do, nor a CLI to follow and govern the system. DB tables have grown at random and financial data has no organization or retention policy.

## Solution

A Python engine, runnable from CLI in development and in Docker on the home mini-server, that makes six peer Agents (Market, Sentiment, Technical, Fundamental, Risk Analyst and Portfolio Manager) work through messages in their Chats. Each agent is invoked only by a Scheduled task. The PM opens an Analysis cycle on a ticker, orchestrates the Analysts, and decides: accept the order, auto-defer, or ask for more. The Analysts write Analysis and coefficients in the state; a deterministic Order Draft translates coefficients into a Bracket order; the Risk Gate checks hard limits; the Approval Queue (for now in automatic mode) sends it to the broker. Every Trade is tracked until exit, with deterministic trailing stop. Everything that happens (messages, LLM and tool calls, tokens and costs, orders, commands) is recorded in the DB; financial data lives in the DB as an organized cache by type, with downsampling. A CLI `trading-agent` lets Luca start, observe, write to agents, approve orders and stop everything.

## User Stories

### Startup, configuration, deploy

1. As Luca, I want to start the engine with a CLI command, so scheduler and agents work continuously.
2. As Luca, I want to run the same engine in a Docker container on the mini-server, so it runs 24/7 without my laptop.
3. As Luca, I want to keep LLM and broker keys and endpoints in `.env`, so secrets do not end up in code or DB.
4. As Luca, I want to keep settings (models, effort, limits, hours, budget, retention) in a dedicated settings file, so I can change them without touching code.
5. As Luca, I want a command to verify configuration, so I discover missing keys or out-of-limit values immediately.
6. As Luca, I want to choose, for each agent, an OpenAI-compatible endpoint and model, so I can use different providers for different roles.
7. As Luca, I want to set per-agent reasoning effort (low, medium, high), so I balance quality and cost.
8. As Luca, I want to change broker credentials as I change LLM credentials, so I can switch from paper to live without code changes.
9. As Agent, I don't want to know whether the broker is paper or live, so I don't have bias in decisions.
10. As Luca, I want data and DB to persist outside the container, so I don't lose anything on restart.

### Scheduled task and Trigger engine

11. As Agent, I want to be invoked only by a Scheduled task, so every activation has a clear cause.
12. As Trigger engine, I want to turn every external alert (price, calendar, earnings) into an immediate Scheduled task, so all sources follow the same path.
13. As Trigger engine, I want a deterministic translator for each source, that from the Scheduled task produces the opening prompt, so the PM always receives a uniform context.
14. As PM, I want to schedule a future Scheduled task on a ticker with a note on what to verify, so I return to the title at the right time.
15. As Market Analyst, I want to schedule Scheduled tasks on my themes, so I follow catalysts autonomously.
16. As Market Analyst, I want a base of fixed activations (pre-market and macro calendar events), so I don't depend only on my tasks.
17. As system, I want a Scheduled task on a ticker already under analysis to enter as a message in the open cycle, so I don't open duplicate cycles.
18. As system, I want two queued Scheduled tasks on the same chat to merge into one composite task, so I don't repeat work.
19. As system, I want the date of a Scheduled task scheduled by an agent to be limited between a configurable minimum and maximum in trading days, so I avoid absurd checks.
20. As system, I want to deliver expired Scheduled tasks even after a restart, without retrying failed ones in a burst, so I neither lose nor duplicate work.
21. As Luca, I want to create a manual Scheduled task on a ticker from the CLI, so I can analyze a title when I want.

### Analysis cycle and messages

22. As PM, I want to open an Analysis cycle when I receive a Scheduled task on a ticker, so I start the analysis.
23. As PM, I want to send an opening message to Sentiment, Technical, Fundamental and Risk Analyst, so they all start together.
24. As PM, I want to receive automatically the latest market view of the ticker's sector, so I have macro context without asking.
25. As Agent, I want to write to any other agent with a message that appears in its chat on that ticker or theme, so I collaborate as a peer.
26. As Agent, I want a request to the Market Analyst on a ticker to be delivered in the ticker's sector chat, so it arrives at the right theme.
27. As Agent, I want a separate chat for each ticker or theme, so I don't mix topics.
28. As Agent, I want my chat to be compacted at each new cycle with the timestamps of the previous and current cycle end, so I have context without exploding tokens.
29. As system, I want to always archive original messages even after compaction, so I can reconstruct everything.
30. As system, I want a generous Cycle Budget on messages and subagent calls for all agents, so I stop loops.
31. As system, I want a deterministic auto-deferral with Inbox notice to trigger when the budget is reached, so a loop doesn't hang.
32. As Agent, I want to call a generic read-only subagent for a scoped task, so I delegate research without dirtying my chat.
33. As system, I want subagents to be unable to write to other agents or create orders, so they remain helpers.
34. As system, I want to run multiple Analysis cycles in parallel up to a configurable maximum, so I cover more tickers together.
35. As Luca, I want to write in any chat of any agent from the CLI, so I can give instructions; my message to the PM counts as a manual Scheduled task.

### State, Analysis and coefficients

36. As Analyst, I want to compile my textual section of the ticker state, so my Analysis remains structured and readable by others.
37. As Analyst, I want to suggest direction (buy, sell, hold) and conviction (0–1), so the PM can aggregate them.
38. As Risk Analyst, I want to set `k_entry` and the risk percentage, so I influence entry and size without writing prices.
39. As Technical Analyst, I want to set `k_stop`, `k_tp` and trailing coefficients, so I adapt exits and protections to volatility.
40. As system, I want to reject suggestions on fields outside the agent's competence or out of limits, so the state remains consistent.
41. As Agent, I want to read the ticker state with other agents' Analyses, so I reply on the merits.
42. As Risk Analyst, I want to bring the contrarian thesis, so the PM decides after a contradiction.

### Order Draft and decision

43. As system, I want to calculate the Order Draft as soon as the state has the minimum inputs, so the PM always has a concrete order to evaluate.
44. As system, I want to recalculate the draft at every coefficient change, so numbers are always consistent.
45. As PM, I want to read the current draft with entry, SL, TP, size and R:R, so I decide.
46. As PM, I want to accept the order (buy, or sell on an open position) indicating the motivation, so I operate.
47. As PM, I want to auto-defer with motivation, so I don't decide when the picture is insufficient.
48. As PM, I want to continue the cycle by writing to agents, so I ask for what is missing.
49. As system, I want every PM decision to be accompanied by a future Scheduled task on the ticker, so no title is forgotten.
50. As system, I want no shorts: a sell is allowed only on an open position, so I respect scope.
51. As PM, I want to read and modify the watchlist, so I decide which titles to follow.
52. As PM, I want to receive at cycle start the deterministic outcome of the previous decision on the ticker and write a one-line lesson, so I learn from mistakes.

### Risk Gate, approval, execution

53. As system, I want the Risk Gate to check every accepted order against hard limits, so no out-of-rule order leaves.
54. As system, I want the Risk Gate to only block, never modify or approve, so it remains a pure check.
55. As system, I want a Risk Gate block to become an auto-deferral with the motivation in the PM chat and a Scheduled task for the next trading day, so the PM knows why.
56. As Luca, I want an order Approval Queue after the Risk Gate, so I can approve manually when I want.
57. As Luca, I want a setting that skips approval and sends immediately, active for now on paper, so I see if the system works alone.
58. As Luca, when approval is manual I want to approve or reject an order from the CLI, so I govern execution.
59. As system, I want to tie approval to the draft hash and expire it if the draft changes, so I don't approve orders different from those seen.
60. As system, I want to re-run the Risk Gate at approval on the updated portfolio, so I don't violate limits meanwhile.
61. As system, I want an order not approved by end of session to expire as auto-deferral, so the queue doesn't fill with old orders.
62. As system, I want my rejection to become an auto-deferral with the motivation in the PM chat, so the PM takes it into account.
63. As system, I want to send only Bracket orders with limit entry, TP and SL, never market orders, so I control price and risk.
64. As system, I want the entry order to expire at the next Scheduled task on the ticker if not executed, so it doesn't stay open forever.
65. As system, I want to send orders only while the market is open, otherwise hold them until opening, so I respect market hours.
66. As system, I want to serialize Risk Gate, approval and sending even with parallel cycles, so two orders don't consume the same cash.
67. As system, I want to send idempotent orders with a client identifier and reconcile them with the broker, so I don't duplicate orders after errors or restarts.
68. As PM, I want to sell an open position with the same ATR formula mirroring the buy, so the exit is also at a controlled limit price.
69. As system, I want to execute the sale by moving the open bracket's TP to the sale price and leaving the SL, so I don't leave the position uncovered.

### Trades and trailing stop

70. As system, I want to record every Trade from entry to exit with all events, so I know exactly what happened.
71. As system, I want to record whether a Trade exits for TP, SL, PM sale or expiry, with prices and times, so I evaluate decisions.
72. As system, I want to activate the trailing stop when the price exceeds the threshold `entry + k_trail_act·ATR`, so I protect the gain.
73. As system, at activation I want to move the stop to breakeven and then follow the maximum at `max − k_trail·ATR` without ever lowering it, so I let profit run.
74. As system, I want the trailing to modify the order at the broker without going through LLMs, so it is fast and deterministic.
75. As Luca, I want to see open and closed Trades from the CLI, so I follow the portfolio.

### Market Analyst

76. As Market Analyst, I want to work outside Analysis cycles on my theme chats, so I follow macro and sectors with continuity.
77. As Market Analyst, I want to update a market view per sector in the state, so cycles receive it.
78. As Market Analyst, I want to write to the PM when a catalyst touches titles in portfolio or watchlist, so a cycle opens for every touched ticker.
79. As Market Analyst, I want to reply to other agents' requests, so I am an available colleague.
80. As system, I want every Market Analyst activation to have its own budget, so I stop its loops.

### Analyst tools

81. As Market Analyst, I want macro series, theme news, economic calendar and sector performance, so I analyze catalysts.
82. As Sentiment Analyst, I want ticker news, analyst ratings and insider transactions, so I judge mood and positioning.
83. As Technical Analyst, I want quote, OHLCV history and indicators (SMA, EMA, RSI, MACD, ATR, pivot), so I read the chart.
84. As Fundamental Analyst, I want balance sheets, balance sheet indicators and dates and surprises of quarterly results, so I evaluate the company and event risk.
85. As Risk Analyst, I want portfolio risk (exposures, concentration, open risk, correlation) and the current draft, so I choose coefficients.
86. As Agent, I want to read the portfolio (cash, equity, positions, open orders), so I reason on the real context.
87. As system, I want no agent tool to send orders to the broker, so execution remains in deterministic code.

### Financial data

88. As tool, I want to read data from the DB and download it via OpenBB or Alpaca only if missing or expired, so I save calls and time.
89. As system, I want to proactively update watchlist and portfolio data (OHLCV after close, calendar and news every day, fundamentals and ratings every week, macro per frequency), so cycles find data ready.
90. As system, I want to organize financial data in tables by type with source and download date, so they remain ordered and traceable.
91. As system, I want a unique key for every data point, so I don't save duplicates.
92. As system, I want a title registry with sector and industry, so I deliver requests to the right theme and calculate exposures.
93. As system, I want to calculate indicators on the fly from bars instead of saving them, so I don't duplicate data.
94. As system, I want to mark as stale a datum that could not be updated, without hiding it, so agents know how much to trust it.
95. As Luca, I want a data refresh command for debugging, so I can force an update.

### Retention and downsampling

96. As system, I want to keep daily prices for 5 years, weekly between 5 and 10 years, monthly beyond, so history doesn't explode.
97. As system, I want to keep hourly bars 90 days and then reduce them to daily, so I contain space.
98. As system, I want to keep full news text 90 days and then only title and summary, so I save space.
99. As system, I want to keep full LLM prompts and responses 180 days and then only metadata, so I save space without losing accounts.
100. As system, I want to keep chats, decisions, orders, Trades and events forever, compressed, so I don't lose history.
101. As system, I want a weekly job that applies retention and frees space, so the DB stays small.
102. As Luca, I want a notice when the DB exceeds a configurable threshold, so I intervene in time.

### Complete record in DB

103. As Luca, I want the DB to register agents with configuration and prompt version, so I know who produced what.
104. As Luca, I want the DB to register chats and messages with author, time and text, so I can reread every conversation.
105. As Luca, I want the DB to register every LLM call with agent, chat, tokens, cost, duration, prompt and compressed response, so I control costs and quality.
106. As Luca, I want the DB to register every tool call with parameters, result and errors, so I understand what data agents decided on.
107. As Luca, I want the DB to register Scheduled tasks, decisions, orders, Trade events and my CLI commands, so I have a complete trace.
108. As system, I want to write the record in blocks without ever stopping agents, so the log doesn't slow work.
109. As system, I want to save repeated texts (system prompts) only once, so I don't waste space.
110. As Agent, I don't want to see tokens and costs, so I am not influenced by them.

### Errors, security, Inbox

111. As system, I want to retry 2 times with increasing wait a failed LLM or tool call, so I overcome temporary errors.
112. As Agent, if the error persists I want to write it in my chat and let the cycle continue, so a fault doesn't block everything.
113. As system, if the PM fails I want a deterministic auto-deferral with notice, so the cycle closes anyway.
114. As Luca, I want a halt command that stops the Trigger engine and blocks new orders, with an option to cancel open ones, so I stop everything in an emergency.
115. As Luca, I want a resume command, so I restart after a halt.
116. As system, I want the Risk Gate to check the halt before every send, so no order slips through.
117. As Luca, I want an Inbox with budget exhausted, Risk Gate blocks, repeated errors, executed or expired orders, halts and DB too large, so I know what needs attention.
118. As Luca, I want to read the Inbox from the CLI, so I don't have to dig into logs.

### CLI and observation

119. As Luca, I want to list cycles and see the detail of one, so I follow the work.
120. As Luca, I want to read an agent chat, so I see how it reasons.
121. As Luca, I want to see the ticker state, so I understand draft and Analysis.
122. As Luca, I want to see and modify the watchlist from the CLI, so I intervene on followed titles.
123. As Luca, I want to list orders and Trades, so I control execution.
124. As Luca, I want to sync the portfolio from the broker, so I align positions and cash.

### Prompt

125. As Luca, I want a Markdown system prompt per agent, versioned in the repository, so I can review and improve it.
126. As system, I want to register the prompt hash used in every LLM call, so I know which version produced every decision.

## Implementation Decisions

**Structure.** Modular monolith in the approved tree (brokers, data, storage, analysis, tools, agents, workflows, execution, interface, config, bootstrap). The current agent code is rewritten (with Luca's authorization): indicators are reused, the broker contract with the Alpaca adapter and the bracket contract, the sizing and limits base of the risk module, the OpenBB and Alpaca data adapters, the market calendar. Current Analyst fixed rules and related adapters become fakes for tests. The PM module via OmniRoute is eliminated. Current prototype tables are replaced with the schema below.

**Deep modules and interfaces.**
- *Engine (Office)*: minimal interface `deliver(scheduled_task)` and `run()` (scheduler loop). Inside: Trigger engine, Scheduled task queue with merging, cycle opening and closing, budget, parallelism, chat compaction. It is the main test point.
- *Agent backend*: replaceable interface `step(agent, chat_context, tools) → messages and tool calls`. MVP implementation with LangGraph on OpenAI-compatible endpoint; scripted fake implementation for tests. Ready for future backends (Claude Code, Pi) via MCP.
- *Agent environment*: the tools, state, chat and orders layer, separated from the runtime, with Pydantic schemas for tool inputs and outputs.
- *Market data provider*: internal contract with OpenBB adapter (default provider yfinance, FRED) and Alpaca (quotes, news, portfolio); DB-first cache layer above the contract.
- *Broker*: existing contract extended with bracket send, modify and cancel, client identifier, reconciliation; Alpaca adapter. No paper/live info exposed to agents.
- *Deterministic calculations* as pure functions: Order Draft, Risk Gate (ordered list of guards, inspired by OpenAlice), trailing stop, Scheduled task translators, downsampling, Scheduled task date limits, Scheduled task merging.
- *Record*: asynchronous block writer to the DB.
- *CLI*: `trading-agent` with commands run, task (create manual Scheduled task), say (write in a chat), cycles list/show, chat show, state show, watchlist, orders list/approve/reject, trades list, portfolio sync, data refresh, inbox, halt/resume, config check.

**Order Draft** (ATR plant approved 2026-06-04):

```
entry = current_price − k_entry·ATR          (buy)
entry = current_price + k_entry·ATR          (sell on an open position)
SL    = entry − k_stop·ATR
TP    = entry + k_tp·ATR
size  = floor(equity × risk_fraction / (entry − SL))
trailing: active from entry + k_trail_act·ATR; stop → entry, then max − k_trail·ATR, never downward
```

Defaults: ATR(14), `k_stop` 2, `k_tp` 3, `k_trail_act` 1.5, `k_trail` 1; `k_entry` decreases as conviction increases. Responsibility: Risk Analyst `k_entry` and `risk_fraction`; Technical Analyst `k_stop`, `k_tp`, `k_trail_act`, `k_trail`. Agents choose coefficients, never prices.

**Risk Gate default limits** (configurable): risk per trade ≤ 1% of equity; position ≤ 10%; sector ≤ 30%; max 30 open positions; cash reserve ≥ 5%; R:R ≥ 1.5; no new entry within 2 trading days of earnings; active halt blocks everything.

**PM decision and ticker Agents.** (Update 2026-11-22, ADR 0004): two-level architecture. The ticker Agent (`ticker:<SYM>`) orchestrates Analysts on the title, writes thesis and coefficients in the ticker Card (versioned dossier) and submits a proposal (`submit_proposal`) to the PM without being able to create orders. The Portfolio Manager compares proposals with portfolio context and deliberates with `decide_proposal`: `accept` (with possible resizing), `defer` (with mandatory future check date), `reject` or `ask` (questions to the ticker agent). Only `accept` starts the deterministic Draft → Risk Gate → approval queue. The PM continues to open cycles (Scheduled tasks) and receive Luca's messages.

**Order flow.** accept → Draft → Risk Gate → Approval Queue (mode `auto` active for now; `manual` with CLI approval tied to draft hash, Risk Gate re-run at approval, expiry at end of session) → serial send to broker at market open. Risk Gate block, user rejection or approval expiry = auto-deferral with motivation in the PM chat and a Scheduled task for the next trading day.

**Scheduled task.** Parameters: recipient agent, chat (ticker or theme), when, source, reason, data. Sources: external alerts (price, calendar, earnings), agent-scheduled tasks, Market Analyst messages to the PM, manual requests. Date limited between configurable min and max in trading days. The scheduler cursor advances only on accepted delivery; no burst automatic retry.

**Budget and concurrency.** Single generous Cycle Budget on messages and subagent calls; own budget for each Market Analyst activation. Parallel cycles up to `max_parallel` (default 3); Risk Gate, approval and send serialized.

**Effort and models.** Per agent: endpoint, model, `effort` (default Analyst medium, PM high, subagent low, ticker agent medium) translated into the provider's reasoning parameter or ignored if unsupported.

**DB schema** (SQLite in WAL, versioned migrations):
- *Agents and conversations*: agents (configuration, prompt hash, status `working`/`waiting`/`idle`), chats (agent, ticker or theme), messages (chat, author, time, text; original archive and compaction summaries).
- *Work*: Scheduled tasks (status, source, merging), cycles, versioned dossiers (`dossier_versions`: facts with author, ts, reference_date, confidence, deterministic `stale` marking), proposals (`proposals`), per-ticker state, watchlist.
- *Orders and Trades*: orders (draft, hash, approval status, client id, broker outcomes), order events, Trades (entry, trailing events, exit and reason), portfolio snapshots.
- *Record*: LLM calls (agent, chat, tokens, cost, duration, prompt and response references), tool calls (agent, tool, parameters, result, error), CLI commands and config changes; large texts in a compressed deduplicated blob table by hash.
- *Financial data*: title registry (sector, industry), OHLCV prices, fundamentals, balance sheet indicators, quarterly results, ratings, insiders, news, macro series, economic calendar, sector performance; every row with source and download date and unique key.
- *Inbox*: notices for Luca.

**Retention.** Daily prices 5 years, then weekly up to 10 years, then monthly; hourly bars 90 days then daily; full news text 90 days then title and summary; prompts and responses 180 days then metadata; chats, decisions, orders, Trades and events forever. Weekly job with incremental vacuum; notice beyond threshold.

**Errors.** 2 retries with increasing wait; then the agent writes it in chat and the cycle continues; PM in error = auto-deferral with notice; data not updated marked stale.

**Deploy.** Dev with `uv` and CLI. Prod with Docker Compose on the Minisforum: `engine` service (scheduler, agents, execution) with volume for DB and `.env` mounted; current dashboard service stays out until cockpit.

## Testing Decisions

- **What is a good test:** verifies externally observable behavior, not implementation. For the engine, only what ends up in the DB is checked (messages, state, orders, Trades, Scheduled tasks, record, Inbox) and what the fake broker receives.
- **Main point (confirmed by Luca):** the engine. Receives a Scheduled task and works until decision, with scripted LLM backend, data provider, broker and clock injected, on a temporary DB. Covers cycle, messages, budget, merging, auto-deferral, order flow, approval, trailing, errors, halt.
- **Pure functions:** Order Draft, Risk Gate, trailing stop, translators, merging and Scheduled task limits, downsampling, tested directly with boundary cases.
- **CLI:** tested by passing through the same engine with a CLI runner.
- **Real test:** a single manual end-to-end smoke test with real LLM and Alpaca paper, marked and launched manually, like the already present read-only Alpaca integration tests.
- **Prior art in repo:** fake broker and Alpaca paper integration tests, indicator tests, LangGraph graph tests with freshness and completeness, SQLite storage tests.

## Out of Scope

Cockpit and web UI; Evaluator (multi-ticker analysis); per-ticker workspace with files and git; tools exposed via MCP and Claude Code or Pi backends; Telegram bridge; agent backtest; PostgreSQL; shorts and partial exits; social sources for Sentiment; Portfolio Allocator and portfolio optimization; cross-ticker lessons and RAG; performance reports and benchmarks; live account execution (the system is broker-agnostic but connects to paper).

## Further Notes

- Decisions with motivation are in the wiki decision log (lines 2026-11-18) and ADRs 0001 and 0002; vocabulary in GLOSSARY.
- Prior art: OpenAlice (Trading as Git, push guard, cursor scheduler), TradingAgents (outcomes and lessons), ziyadal and Jiangge89 (SQLite checkpoint, costs, Pydantic schemas, approval), Silvio Baratto optimizer (LLM chooses parameters, code calculates).
- To verify before the ticket on data: whether analyst ratings and insiders are available via free providers through OpenBB or require FMP.
- System prompts are written by agents as drafts in the agents ticket; Luca reviews them.
