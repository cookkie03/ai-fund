# AI Fund

A multi-agent research and decision-support system for US equities. Six peer agents (Portfolio Manager, Market, Sentiment, Technical, Fundamental, Risk Analyst) discuss each ticker through chat messages, each invoked by a scheduled task. LLMs propose and debate; order drafting, the Risk Gate, trailing stops and execution are deterministic, tested code. Paper trading only (Alpaca).

**Live demo:** https://cookkie03.github.io/ai-fund/ — synthetic data only; it never connects to a broker or runtime. Not financial advice.

Formerly "Trading Agent". The CLI command is `ai-fund` and the variables are `AI_FUND_*`; the old `TRADING_AGENT_*` variables (rename them in `.env`) and the `trading-agent` command no longer work ([ADR 0009](docs/adr/0009-ai-fund-names-with-legacy-fallback.md)). Compose and the image use the new names; the `trading-agent.db` file and the `trading-agent-data` volume keep the old name, so existing data stays where it is.

Cycle flow on a ticker:
Scheduled task → the PM writes to the four analysts → the analysts reply (and the Risk Analyst calibrates position sizing) → code computes the order draft → the PM accepts or defers it → the Risk Gate can only block → a bracket order (limit + take profit + stop loss) is placed on Alpaca, automatically or after manual approval. Every decision schedules a future check.

## Safety

- Paper trading only: the system targets the Alpaca account whose URL and keys are configured; there is no live-trading switch in the code.
- The Risk Gate can only block orders that violate numeric limits; it never approves or modifies them.
- A halt button stops everything and cancels open orders.

## Quick start with Docker Compose

```bash
docker compose up -d --build
```

Then open `http://127.0.0.1:3000` (port `COCKPIT_PUBLIC_PORT`, default `3000`, bound to `127.0.0.1`). At first boot the cockpit asks you to create a password; then it asks you to log in.

1. In **Settings → Accounts**, create an account and enter the broker URL and keys plus an LLM endpoint.
2. The LLM endpoint can be any OpenAI-compatible endpoint, for example a local gateway or OpenRouter (`https://openrouter.ai/api/v1`).
3. Broker keys, LLM API keys and vendor credentials are stored encrypted in the database and entered from the UI; no `.env` for each account is needed.

Healthcheck: `GET /healthz` (unauthenticated). Account-scoped APIs live under `/acct/{id}/v1/` (the legacy `/v1/` routes point to the first running account). To run CLI commands inside the container:

```bash
docker compose exec -T engine uv run --no-sync ai-fund <command>
```

Forgotten password: create an empty `reset-password` file in the data volume and restart:

```bash
docker compose exec engine touch /data/reset-password && docker compose restart engine
```

## Configuration from the UI

Configuration lives in the database and is entered from the cockpit (Settings → Accounts): accounts, broker credentials, LLM endpoints and vendor credentials are stored encrypted (`control.db`, Fernet at rest). The single container runs a single process with one supervisor keeping a Runtime for each account.

At first boot, `.env` (or environment variables) is read only once, to adopt an existing `trading-agent.db` as the first account ("Main"); after that migration the environment is no longer read for those values. Non-secret defaults live in `config/office.toml` (`approval_mode`, `max_parallel`, `[budgets]`, `[schedule]`, `[retention]`, `[limits]`, `[agents.*]`). Verify configuration with:

```bash
uv run ai-fund config check
```

## Development

You need [uv](https://docs.astral.sh/uv/) and Node.js 22.19 or later, on Linux, macOS or WSL.

```bash
uv sync
uv run python scripts/dev.py --synthetic   # invented data: no broker, no LLM, no keys
uv run python scripts/dev.py               # the real engine, with your accounts
```

The first run also installs the Node packages. One command starts engine and cockpit, marks each line of the logs with `[engine]` or `[cockpit]`, and stops both with `Ctrl+C`. Open <http://127.0.0.1:5174> and choose a password. The two modes keep separate data: `var/synthetic/` and `var/`. If a port is busy, set `AI_FUND_API_PORT` or `COCKPIT_PORT`.

Tests:

```bash
uv run pytest -q                              # offline suite (broker, LLM and data faked)
uv run pytest tests/integration/test_office_smoke.py --alpaca-paper -q -s   # opt-in: real LLM, fake broker (ADR 0010)
```

Lint:

```bash
uv run ruff check .
```

Frontend:

```bash
cd frontend
npm ci
npm run typecheck
npm run build
```

## Static demo

Public demo: <https://cookkie03.github.io/ai-fund/>

The cockpit demo uses only synthetic data and does not connect to the Runtime, the broker or any trading service. Interactions are simulated; the reset button restores the initial data. Do not use the demo for financial decisions.

To build and try it locally:

```bash
cd frontend
npm ci
npm run build:demo
npm run preview:demo
```

Open `http://127.0.0.1:4173/ai-fund/`; navigation uses hash URLs, shareable even after reloading. The demo build is the only one with base path `/ai-fund/`: `npm run build` keeps producing the normal cockpit.

The `.github/workflows/pages.yml` workflow publishes the static build to GitHub Pages on every push to `main` or on manual dispatch. The first time, set **Settings → Pages → Build and deployment → Source** to **GitHub Actions**; the workflow does not change repository settings. The demo build is also verified by CI on every pull request.

## Repository layout

Python packages (`agents`, `analysis`, `brokers`, `config`, `data`, `execution`, `interface`, `prompts`, `runtime`, `scheduling`, `storage`, `tools`, `workflows`) plus `frontend/` (the cockpit), `docs/` and `wiki/` (Italian design wiki). The module map, dependency direction and main flows are in [`docs/architecture.md`](docs/architecture.md). `telegram-claude/` and `ops/` are separate tools not connected to the engine.

## Links

- [`docs/external-agents.md`](docs/external-agents.md) — using AI Fund from Claude Code, Codex or scripts (CLI and MCP server)
- [`docs/architecture.md`](docs/architecture.md) — code structure and dependencies
- [`docs/git-workflow.md`](docs/git-workflow.md) — release and worktree procedure
- [`docs/documentation.md`](docs/documentation.md) — documentation maintenance
- [`wiki/`](wiki/) — Italian design wiki (requirements, decisions, backlog)
