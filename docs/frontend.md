# Frontend Design Rules

## Design authority
- Impeccable is the primary design authority.
- Figma is the source of approved design references.
- 21st.dev is the component discovery library.
- shadcn/ui is the foundational component system.
- Taste is used for visual exploration, not as a
  mandatory style for operational screens.

## Product design
- Design a professional trading terminal.
- Prioritize information density and readability.
- Use tabular numerals for financial values.
- Use consistent colors for PnL and order status.
- Minimize unnecessary animations.
- Support responsive layouts and keyboard navigation.
- Avoid generic SaaS dashboard aesthetics.

## Trading-specific UX
- Always show the active broker account; accounts are selectable.
- Never expose a paper/live mode: an account is paper or live only by its
  credentials (see PRODUCT.md).
- Display connection and market-data freshness.
- Handle loading, empty, error and stale-data states.
- Make order execution and risk controls explicit.
- Never use mock data in production interfaces.

## Quality assurance
- Run Impeccable critique and audit.
- Verify layouts with Playwright.
- Capture screenshots at desktop and mobile sizes.
- Fix visual inconsistencies before completing tasks.
## Cockpit pages (decided 2026-11-20)
Six pages, one design system. Details in `PRODUCT.md`. The idea of the **colleague agent** pervades the entire UI: the user works on the same material as the agents, with the same reads and writes via the Runtime.
1. **Assistant** (home): chat with the Bridge agent, user's peer. it can act through the same commands as the user.
2. **Office**: agents, their chats (read and write) and stream of tool calls.
3. **Terminal**: modern and dense page on TradingView lightweight-charts, main environment of the Technical Analyst: price, volumes, indicators and shared agent/user drawings; open and pending orders; active agents on the instrument; shared and modifiable watchlist. No order book.
4. **News**: the agents' news environment, with the same tools: read, filter, select and send news to agents.
5. **Portfolio**: statistics, exposure, allocation, positions, trades; metrics and risk limits the portfolio must respect.
6. **Settings**: agents, models, prompts, schedule, budget, provider, account, DB, Runtime health.

Visual direction: the standard of each genre executed at the level of the best products, modern and beautiful components for professional application, without metaphors. User input is an opinion that agents weigh; the Risk Gate remains sovereign.

## Impeccable workflow
1. `shape`: a page brief (job, real Runtime data, states, interactions), in `.impeccable/` as surface brief.
2. Quality references (not to copy): Terminal like TradingView and IBKR TWS; Assistant and Office like Claude, Linear and Slack apps; professional Portfolio in information and modern in use (Revolut, Trade Republic, but denser). No direction round-trip with metaphors.
   Order: common shell + Terminal first.
3. Shared system: shell, tokens and shadcn components once only, then pages.
4. Build in code page by page (operational surfaces are code-led), with backend gaps closed before the page that uses them.
5. For each page: `critique`, `audit`, Playwright desktop and mobile screenshots, finish review.
6. At end of build: `DESIGN.md` from built code (documenter).

## Chosen style: Legend (2026-11-21)

Among three variants — A Calm inspired by Linear, B Legend inspired by Robinhood Legend and C Borsa inspired by macOS — Luca chose B Legend. He approved the applied result: «so it's fine».
The background is almost black. Modules are separate graphite tiles separated by 10 px. Price is large, at 30 px. Controls are segmented, author avatars are full and the chart is without grid.

The layout works like VS Code. The watchlist hides with Ctrl/⌘ B, the activity panel with Ctrl/⌘ Alt B and orders with Ctrl/⌘ J. Panels resize by dragging the space between tiles. The layout is saved in the browser.

Radii are concentric: 12 px for the tile, 8 px for the control, 6 px for the element and 4 px for the tag. Circles are reserved for avatars and status dots. The complete system is described in [`DESIGN.md`](../DESIGN.md).

## Code

- The pages talk to the program through two hooks of `src/lib/runtime/hooks.ts`: `useRead(name, query)` shows data and `useCommand(name)` changes something. A refusal rejects with `CommandRefused`. Older `features/*/api.ts` files that call `client.read` themselves are being replaced by these hooks.
- Every type of a read or command comes from the program: `src/lib/runtime/client.ts` imports `server/src/api/contract.ts` with `import type`. Do not declare them again. Change the function in `server/` and the pages follow.
- Events of the program refresh the reads that they make old (`freshness.ts`, `sse.ts`).

## Run it

`cd server && npm run dev -- --synthetic` starts program and cockpit on invented data (see the [README](../README.md#development)). Vite serves on `COCKPIT_PORT` (default 5174) and passes `/v1` and `/acct` to `COCKPIT_RUNTIME_URL`, so the browser stays on one origin: the program sends no CORS headers. `npm run dev` of `server/` sets the address; running only `npm run dev` here, set it yourself (the default is `http://127.0.0.1:8766`).

## The API

The routes are in `server/src/api/`. Every `/v1` and `/acct/{id}/v1` route needs a session or a token ([security.md](security.md)).

- `GET /v1/read/{name}?filter=value`: data. Names: `node server/src/main.ts names`. Bars and indicators are `read/bars` and `read/indicators`.
- `POST /v1/commands/{name}` with a JSON body and an `Idempotency-Key` header: a repeated key gives the saved answer. The answer is `{"ok": ..., "data": ..., "reasons": [...]}`; a refusal is `ok: false`, not an HTTP error. A command that touches money needs `confirm: true`, and `close_position` and `modify_exit` accept `dry_run: true` for a preview.
- `GET /v1/events`: server-sent events, replayed from `Last-Event-ID` or `?after=`.

## Portfolio numbers

`server/src/analysis/portfolio-metrics.ts` computes them: risk-free rate 0, 252 trading days, one equity point per UTC day. Below the minimum data a metric is `null` and listed as insufficient, never a guess: 10 daily values for volatility; 20 for Sharpe, Sortino, beta and correlation; 5 closed trades for win rate, profit factor and expectancy.

## Public static demo (2026-12-06)

The GitHub Pages demo reuses the same UI and the same typed `RuntimeClient`, but replaces HTTP transport with `DemoRuntimeClient` (`frontend/src/lib/runtime/demo-client.ts`). The synthetic dataset lives in `frontend/src/lib/runtime/demo-data.ts`: it answers all `/v1/read/*` reads, `/v1/commands/*` commands and `/v1/health` without network. The demo client is selected only with `VITE_DEMO=1`, set by `npm run build:demo` (`vite build --mode demo`).

- **Isolation**: in demo no `fetch`, `EventSource`, credential or internal endpoint is used; commands modify only in-memory state and queries are invalidated locally instead of SSE.
- **Routing**: the demo build uses `HashRouter` and base `/ai-fund/`, so refresh and direct links work on Pages without server fallback. The normal build remains on `BrowserRouter` and base `/`.
- **Labels**: fixed demo badge, account «DEMO · paper account» and reset button that empties cache and storage and reloads initial state.
- **Deploy**: `.github/workflows/pages.yml` publishes only from `main`; CI also runs `npm run build:demo` on every pull request.

The demo is not a production environment and does not demonstrate Runtime or broker operation.

To try it locally, run this in `frontend/` and open `http://127.0.0.1:4173/ai-fund/`:

```bash
npm ci
npm run build:demo
npm run preview:demo
```

In a fork, set **Settings → Pages → Source** to **GitHub Actions** once: the workflow does not change repository settings.

## Access (2026-12-06)

Outside the demo, `App` passes from `AuthProvider` (`src/app/auth/`): `/v1/auth/status` decides between password creation screen, login screen and cockpit. A 401 from the API returns to login; "Log out" is in the account menu. The demo build does not show login.

## Operational timeline (2026-12-22)

Agents › Queue shows one timeline for the whole office; an instrument's Timeline tab and a core agent's Activity tab show their part of it. All three use the read `timeline` (`server/src/runtime/reads/timeline.ts`), which keeps three kinds of facts apart:

| List | What it holds | Time |
|---|---|---|
| `past` | Stored events: delivered tasks and alerts, closed analyses, proposals, orders, trades and their reviews, halt, program start and stop | When it happened |
| `planned` | Pending scheduled tasks, and macro and earnings dates of the next 14 days | The stored due time, or the next retry |
| `armed` | The price, earnings, macro and market shock alert rules in force and the tickers they watch | None: they fire when their condition is met |

Examples: `{"type": "cycle.closed", "ts": "…", "ticker": "NVDA", "status": "deferred"}`, `{"id": "task:12", "type": "task", "ts": "…", "ticker": "AMD", "source": "agent"}`, `{"kind": "price", "tickers": ["NVDA"], "settings": {"atr_k": 2.0}}`.

The view is read-only: a task is added with "Assign task" or "Add reminder", and a rule is changed in Settings › Alert rules. Times are in the browser's time zone, named on the Now line.

Not on the timeline, because the program does not store it: the next run of its recurring jobs, the expiry of an order that waits for approval, and when a task was merged or cancelled. There is no command to cancel a task, run it now or change its time.

## Failed reads (2026-12-22)

A read that failed is never drawn as an empty list or as 0. `readFailed(query)` in `src/app/data/not-loaded.tsx` tells the two apart; a failed refresh keeps the last data. The same file has the two notices: `NotLoaded` takes the place of one list, `MissingReads` names the failed reads of a view built from several. A number that was not read is shown as "—".

When the program does not answer before sign-in, the cockpit shows "program unreachable" and asks again every 5 seconds. When only the event stream drops, the badge in the top bar says "Reconnecting…" until the stream is open again.

## Map of an analysis (2026-12-22)

Instrument › Analysis shows one analysis at a time, the latest first: who spoke to whom, the tools each agent used, the decision and the order. It is read-only, drawn with plain SVG, and refreshed by the live events while the analysis runs. On a phone the same facts are a list.

It uses the read `analysis_map` (`server/src/runtime/reads/analysis-map.ts`), which reads only stored rows: messages, tool calls, the proposal, its order, and the reason written when the system ends an analysis without a trade. Example of a link: `{"from": "ticker:NVDA", "to": "risk_analyst", "messages": 1}`.

Not on the map, because it is not stored: the vendor behind each reading, and the order of an analysis older than the link between orders and proposals (#99).

## Which account a page works on (2026-12-23)

No page opens before the account list is known. The cockpit stays on the chosen account even when it stops, and says that it is not running: only the user moves it to another one, or a command could reach an account they did not choose. The first visit opens an account that runs.

## Browser tests

`frontend/e2e/` checks the path browser → API → program → database on the synthetic host (`server/dev/host.ts`): the broker, the market data and the model are fake, everything between them and the browser is the production code.

```bash
cd frontend
npm run build                       # the host serves frontend/dist
npx playwright install chromium     # only the first time
npm run e2e                         # E2E_PORT changes the port (default 8791)
```

The suite starts the host on a new temporary database and deletes it at the end. In the CI it uses the Chrome of the machine. Its tests are the steps of one visit, in order: access, a saved alert rule, a task that becomes an order sent only after the approval, another account, the program killed and started again. Keep it this small: a detail of one page belongs in a cheaper test. It does not cover a real broker, model or vendor, or access from another device.

## What the cockpit does not have yet

Every page reads the program; only the demo build has data of its own. These parts are missing and say so on the page:

| Page | Missing |
|---|---|
| Home | A limit for the open risk |
| Decisions | A stored register of decisions: the history is rebuilt from orders, proposals and Assistant actions |
| Markets, Instrument, News | Alert rules for a single instrument or story (the general rules are in Settings › Alert rules) |
| Agents | Cost per day against the daily budget; cancel, run now or move a queued task |
| Settings | Notification settings |
