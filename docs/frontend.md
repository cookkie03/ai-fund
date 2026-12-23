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
1. **Assistant** (home): chat with the Bridge agent, user's peer. UI/UX is designed now; the agent is implemented later in the Runtime.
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

## First build and refinement (2026-11-21)
- Claude Opus 5.5 and GPT 6.1 Terra executed the same shell and Terminal handoff. Luca chose the Opus build (branch `claude/cockpit-frontend-opus-54052e`, to be merged only with his ok).
- The build is professional but not yet beautiful. An "Apple-like" refinement follows, without liquid glass:
  - levels instead of flat gray and 1 px lines: the sidebar recedes, content advances, more space;
  - typographic hierarchy: large and prominent price, labels receding;
  - quiet chart: thin lines, barely visible grid, no overlapping labels, color only where needed;
  - smooth movement on transitions, hover and panels;
  - curated agent buttons, tables and badges, never default.
- Refinement references: Robinhood Legend (closest), macOS Stocks app, Linear (recent redesign), Raycast, Things 3, Finder and Xcode panels.
- The chart remains TradingView lightweight-charts with lightweight-charts-drawing: only style changes.
- Single chart state (approved): ticker, timeframe, indicators, drawings with author and state, notes live in the Runtime. UI and agents read and write the same state with commands and events; the library is only a view.
- Flow: direction variants served to Luca on Mac, then application to shell and Terminal, critique, audit and `DESIGN.md` update.

### Chosen style: Legend (2026-11-21)

Among three variants — A Calm inspired by Linear, B Legend inspired by Robinhood Legend and C Borsa inspired by macOS — Luca chose B Legend. He approved the applied result: «so it's fine». The commit is `3167eac` on branch `claude/cockpit-frontend-opus-54052e`, not yet merged.

The background is almost black. Modules are separate graphite tiles separated by 10 px. Price is large, at 30 px. Controls are segmented, author avatars are full and the chart is without grid.

The layout works like VS Code. The watchlist hides with Ctrl/⌘ B, the activity panel with Ctrl/⌘ Alt B and orders with Ctrl/⌘ J. Panels resize by dragging the space between tiles. The layout is saved in the browser.

Radii are concentric: 12 px for the tile, 8 px for the control, 6 px for the element and 4 px for the tag. Circles are reserved for avatars and status dots. The complete system is described in `DESIGN.md` on the build branch.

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

Agents › Queue shows one timeline for the whole office; an instrument's Timeline tab and a core agent's Activity tab show their part of it. All three use `GET /v1/read/timeline?ticker=&agent=&limit=` (`runtime/reads/timeline.py`), which keeps three kinds of facts apart:

| List | What it holds | Time |
|---|---|---|
| `past` | Stored events: delivered tasks and alerts, closed analyses, proposals, orders, trades and their reviews, halt, Runtime start and stop | When it happened |
| `planned` | Pending scheduled tasks, and macro and earnings dates of the next 14 days | The stored due time, or the next retry |
| `armed` | The price, earnings, macro and market shock alert rules in force and the tickers they watch | None: they fire when their condition is met |

Examples: `{"type": "cycle.closed", "ts": "…", "ticker": "NVDA", "status": "deferred"}`, `{"id": "task:12", "type": "task", "ts": "…", "ticker": "AMD", "source": "agent"}`, `{"kind": "price", "tickers": ["NVDA"], "settings": {"atr_k": 2.0}}`.

The view is read-only: a task is added with "Assign task" or "Add reminder", and a rule is changed in Settings › Alert rules. Times are in the browser's time zone, named on the Now line.

Not on the timeline, because the Runtime does not store it: the next run of its recurring jobs, the expiry of an order that waits for approval, and when a task was merged or cancelled. There is no command to cancel a task, run it now or change its time.

## Failed reads (2026-12-22)

A read that failed is never drawn as an empty list or as 0. `readFailed(query)` in `src/app/data/read.ts` tells the two apart; a failed refresh keeps the last data. `src/app/data/not-loaded.tsx` has the two notices: `NotLoaded` takes the place of one list, `MissingReads` names the failed reads of a view built from several. A number that was not read is shown as "—".

When the Runtime does not answer before sign-in, the cockpit shows "Runtime unreachable" and asks again every 5 seconds. When only the event stream drops, the badge in the top bar says "Reconnecting…" until the stream is open again.

## Map of an analysis (2026-12-22)

Instrument › Analysis shows one analysis at a time, the latest first: who spoke to whom, the tools each agent used, the decision and the order. It is read-only, drawn with plain SVG, and refreshed by the live events while the analysis runs. On a phone the same facts are a list.

It uses `GET /v1/read/analysis_map?id=` (`runtime/reads/analysis_map.py`), which reads only stored rows: messages, tool calls, the proposal, its order, and the reason written when the system ends an analysis without a trade. Example of a link: `{"from": "ticker:NVDA", "to": "risk_analyst", "messages": 1}`.

Not on the map, because it is not stored: the vendor behind each reading, and the order of an analysis older than the link between orders and proposals (#99).

## Which account a page works on (2026-12-23)

No page opens before the account list is known. The cockpit stays on the chosen account even when it stops, and says that it is not running: only the user moves it to another one, or a command could reach an account they did not choose. The first visit opens an account that runs.

## Browser tests (2026-12-22)

`frontend/e2e/` checks the path browser → API → Runtime → database on the synthetic host (`scripts/e2e_cockpit_server.py`): the broker, the market data and the model are fake, everything between them and the browser is the production code.

```bash
cd frontend
npm run build                       # the host serves frontend/dist
npx playwright install chromium     # only the first time
npm run e2e                         # about 35 seconds; E2E_PORT changes the port (default 8791)
```

The suite starts the host on a new temporary database and deletes it at the end. In the CI the suite uses the Chrome of the machine. Its tests are the steps of one visit, in order: access refused without a session; password created, a wrong one refused, sign-in; an alert rule saved and read back from the database file; no page before the account is known; a task that becomes an order, sent only after the approval; another account chosen, with a command that reaches only its database; the Runtime killed and started again, with the page catching up without a reload. Keep it this small: a detail of one page belongs in a cheaper test.

What it does not cover: a real broker, a real model, real vendors, and access from another device.

## What the cockpit does not have yet

Every page reads the Runtime; only the demo build has data of its own. These parts are missing and say so on the page:

| Page | Missing |
|---|---|
| Home | A limit for the open risk |
| Decisions | A stored register of decisions: the history is rebuilt from orders, proposals and Assistant actions |
| Markets, Instrument, News | Alert rules for a single instrument or story (the general rules are in Settings › Alert rules) |
| Agents | Cost per day against the daily budget; cancel, run now or move a queued task |
| Settings | Notification settings |
