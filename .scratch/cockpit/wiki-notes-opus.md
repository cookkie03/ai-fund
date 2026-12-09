# Wiki notes — frontend Opus session (shell + Terminal)

Things that should be updated in wiki (not modified by this session):

## Backend: defects/gaps found by frontend
- **SSE `/v1/events`**: HTTP headers start only at first `yield` (event or `: ping` after 15 s). A quiet Runtime leaves the browser in "connecting" for up to 15 s. Suggested fix: `yield ": connected\n\n"` immediately on opening in `runtime/http.py`. The cockpit treats the first attempt as neutral "Connecting…".
- **`OrderDTO`** reads `qty/limit_price/stop_loss` from draft, but draft saves `quantity/entry/stop/take_profit/risk_reward/risk_amount/notional` → in DTO `qty=0`, `limit_price=None`. Frontend reads `draft_json` first (`frontend/src/lib/orders.ts: orderFigures`). Align in `runtime/queries.py`.
- **Approval mode** (manual/auto) not exposed in `/v1/health`: cockpit can't tell whether an order awaits Luca or goes automatically. Suggested `approval_mode` field in health.
- **No quote endpoint**: watchlist price and change derived from 1h bars (`useWatchBars`). A `GET /v1/read/quotes?tickers=` would avoid N requests.
- **No Runtime registry**: cockpit accounts come from `VITE_COCKPIT_RUNTIMES` (JSON `[{id,label,url}]`), default local proxy.
- `approve_order` during Halt responds `ok:false, status:"deferred", reasons:["System is halted"]` and the order goes at resumption: to document (cockpit disables Approve during Halt).

## Frontend (new wiki page "Cockpit")
- Stack: React 19, Vite 8, Tailwind 4, shadcn (radix), TanStack Query 5, lightweight-charts 5.3 + lightweight-charts-drawing 0.11, Inter. `frontend/` replaced entirely (old draft removed).
- Dev startup: `uv run python scripts/dev_cockpit_server.py --port 8766 --db data/dev-cockpit-opus.db` (re-seed at every start, `--approval-mode manual|auto`), then `cd frontend && npm run dev` (port `COCKPIT_PORT`, default 5174; proxy `/v1` → `COCKPIT_RUNTIME_URL`, default `http://127.0.0.1:8766`).
- Dev scenario (`scripts/dev_cockpit_scenario.py`): deterministic 15m NYSE bars for AAPL NVDA MSFT AMD JPM XOM LLY TSLA GOOGL META AMZN; unknown symbols → no bars ("ticker without data" state). Watchlist with mixed authors, signed annotations, orders in all states, open/closed trades, 60-day equity, inbox. Development only: never in production.
- UI concepts: author as color+monogram (Luca amber; agents), "author levels" on chart (show/hide/highlight drawings by author), agent drawings locked, Luca's saved as annotations `added_by=cockpit`.
- Freshness: Live / Connecting… / Stale (>30 s without sync or stream reconnecting) / Runtime unreachable (banner, desaturated content, suspended commands).
- Design system: `DESIGN.md` + `.impeccable/design.json` in repo.
