# Impeccable brief: shell + Terminal (confirmed by Luca on 2026-11-20)

Mode: **Operate**. Build path: **code-led**. Visual direction: **category standard** executed at the level of the best products, without metaphors (Luca's choice after two rounds of directions; first-hand seed `seed:f38469220b10fc8f`, canon chosen at second round). Full context: `PRODUCT.md`, `docs/frontend.md`, `docs/dashboard.md` (Runtime API).

## Job and audience

Luca, sole owner, enters the autonomous office as a **jack-of-all-trades colleague** from desktop or phone. The engine doesn't wait for him: he observes, directs and works on the same material as the agents. The Terminal is the technical page: the chart is the Technical Analyst's main environment, shared with Luca.

## Quality references

TradingView and Interactive Brokers TWS for the Terminal; Claude app, Linear and Slack for agent panels and Bridge. Modern and beautiful professional application components, single dark theme, tabular numbers.

## Shell (common to the six pages)

- Sidebar: Assistant, Office, Terminal, News, Portfolio, Settings; Inbox with counter.
- Top bar: active account and selector (one Runtime per account), Runtime status and broker stream with data age, market hours, equity and today's P&L, Halt.
- Side panel openable from every page with the **Bridge** (UI only for now: the agent is implemented later in the Runtime) and field to write to an agent with `@agent`.
- Active Halt and unreachable Runtime change the entire shell visibly.

## Terminal

- **Left, shared watchlist**: price, change, mini-chart; each row says who added it (Luca or agent), when and with which note. Add, remove, annotate with the same agent commands (`add_watchlist`, `remove_watchlist`).
- **Center, chart**: candles and volumes, indicators (e.g. EMA, RSI, ATR) in panels; above the chart, levels and lines from agents signed by author, Luca's drawings that agents read, entry/TP/SL/trailing of open trades. Default timeframe 1h (`bar_timeframe`). Library: see `.scratch/cockpit/chart-library.md` (research in progress).
- **Right, activity on the instrument** (initial idea, to verify in build: Luca doubts it is coherent): agents working on it, last cycle, current thesis and coefficients from `ticker_state`; message to an agent on that ticker.
- **Bottom, orders**: Open, Pending, Executed, Trades tabs; pending approvable/rejectable with confirmation (`approve_order` with `confirm: true`, `reject_order`) in manual accounts, with Risk Gate outcome.
- No order book.

## States

Loading (skeleton), empty watchlist, ticker without data, stale data (SSE disconnected, visible age), Risk Gate or domain rejection (`ok: false` with reasons), Halt, Runtime unreachable. Never fake data in production; dev data comes from `build_test_office` + `Runtime` (see `docs/dashboard.md` §3.1).

## Responsive

Phone (390 px): chart first, then watchlist, activity and orders as cards. Everything usable from keyboard.

## Backend needed before build (in the Runtime)

- OHLCV reading (and indicators, if the chosen library doesn't calculate them client-side), the same data used by agents.
- Chart annotations: table, read and write for the frontend with author signature, SSE event on every modification. Agent tools on annotations come later.
- Browser connection: Vite proxy to the Runtime (no CORS), SSE stream without Authorization header in loopback.

## Out of scope

Working Bridge, order book, other pages beyond shell and Terminal, Technical toolset on the chart (next versions).

## Closing (Impeccable rule)

Unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance.
