# HANDOFF: local production setup (Debian)

> Date: 2026-12-06 · Branch: `claude/production-readiness` (from `main` @ `ab60a97`)
> Objective: serious stack production on this Debian machine, reachable on
> `https://fund.tail0f7f67.ts.net` (tailnet only).

## User decisions (do not reopen)

- `approval_mode = "auto"` stays: orders go to the broker without confirmation.
- The software **does not distinguish paper and live**: it operates on the account that `ALPACA_TRADING_URL` and the keys point to. Today the `.env` points to a paper account.
- **OmniRoute is discontinued.** The LLM provider is a generic OpenAI-compatible endpoint; in production OpenRouter is used.
- Orchestration: implementation work is delegated to OpenCode (skill `opencode-delegate`).
  `omniroute/my-combo` is no longer available; `kilo/kilo-auto/free` works, with fallback
  `openrouter/openrouter/free`.

## Done and verified

Commits on the branch:
1. `2caeaf3`: generic LLM provider (`LLM_BASE_URL`, `LLM_API_KEY`, optional `LLM_MODEL`;
   connection test `omniroute` → `llm`) and broker-agnostic (`ALPACA_TRADING_URL`
   mandatory, passed to alpaca-py via `url_override`; `AlpacaOrders`, `OrderRequest`,
   `OrderSubmission`).
2. `14fdb59`: working Docker stack. The engine requires `TRADING_AGENT_API_TOKEN`,
   the healthcheck sends it, nginx injects it server-side on `/v1/`
   (`frontend/nginx.conf.template`). Removed the `omniroute_default` network. README and
   `.env.example` rewritten, removed the `manual` advice, removed `HANDOFF-deploy.md`.

Checks performed:
- 522 unit tests green (`.venv/bin/python -m pytest -m "not integration" -q`); normal frontend build
  and demo ok.
- `docker compose up -d --build`: engine *healthy*, cockpit active. Without token the API returns 401;
  through the cockpit `/v1/health` returns 200 and SSE stream `/v1/events` works.
  `trading-agent config check` inside the container gives "no issues found".
  `broker_stream_connected: true`.

## `.env` state (local, never committed)

- Contains `LLM_BASE_URL` (OpenRouter), `LLM_API_KEY`, `LLM_MODEL=openrouter/free`, the Alpaca
  keys and `ALPACA_TRADING_URL`.
- Added in this session: `TRADING_AGENT_API_TOKEN` (generated) and `COCKPIT_PUBLIC_PORT=4318`.
- Old OmniRoute lines are commented. Backup copy made before modification:
  `/tmp/claude-1000/s/410258716350/scratchpad/env.bak` (temporary).

## Open blockers

1. **OpenRouter rejects calls (404).** With `openrouter/free` all 10 endpoints are
   excluded from the account privacy settings: "ZDR violation (account settings)" and
   "(guardrail)". The user must choose between:
   - loosening the Zero Data Retention constraint on <https://openrouter.ai/settings/privacy>;
   - setting in `LLM_MODEL` (or per agent in `config/office.toml`) a model with ZDR endpoint.

   Until this is resolved the agents cannot reason.
2. **`fund.tail0f7f67.ts.net` not verified from another device.** `tailscale serve
   status` shows `svc:fund → http://127.0.0.1:4318`, and the cockpit now listens on that port
   (`COCKPIT_PUBLIC_PORT=4318`). From this host Tailscale service names (`fund`,
   `appflowy`, …) do not resolve, so it must be tested from another tailnet device.

## Next steps toward production

1. Resolve the OpenRouter blocker, then repeat the LLM test in the container:
   `docker compose exec engine uv run --no-sync trading-agent config check` and the smoke test
   (`tests/integration/test_office_smoke.py`, see README).
2. Open `https://fund.tail0f7f67.ts.net` from another device and check cockpit,
   live events and settings work.
3. Full test on current account (issue #22): a complete ticker → bracket order cycle.
4. **Automatic backups** of volume `trading-agent-data`. `storage/backup.py` already exists, but
   nothing runs it: a systemd timer or cron on the host is needed.
5. **Alerts** if the engine stops or becomes unhealthy (issue #31: email/Telegram).
6. Boot startup: Docker has `restart: unless-stopped`; verify the docker service is
   enabled.
7. Open features: #14 (cockpit on real Runtime), #21 (alerts and trailing at
   bar close), #20 (agent contracts); prompts in `prompts/` still "DRAFT".
8. Cleanup: close issues #10, #11, #15 if the user agrees; ruff reports 2 preexisting errors
   in `storage/office_db.py` (lines 1973, 1985).

## Practical notes

- In `.venv` the `pytest` script points to the old path `ai-fund.staging`: use
  `.venv/bin/python -m pytest`, or recreate the venv.
- `skills-lock.json` and `.playwright-mcp/` have local changes unrelated to this work,
  left out of commits.
- Useful commands:
  ```bash
  docker compose up -d --build
  docker compose ps
  docker compose logs -f engine
  curl -s http://127.0.0.1:4318/v1/health
  ```
