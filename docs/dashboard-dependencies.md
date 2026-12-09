# Dashboard dependencies

Status: integration requests, 2026-10-31. Owner: 🛠 Luca.

The dashboard does not create a second persistence. It consumes a `DashboardReadModel` via read-only HTTP endpoints; the current empty adapter explicitly exposes unavailable data.

## Requests to the DB integrator

1. Expose a coherent snapshot with `observed_at`, `source` and `freshness`.
2. Provide portfolio snapshot, cash, equity, positions and orders already deduplicated/sourced from the persistent read model.
3. Return watchlist, events/triggers and last run state when they exist; do not fill missing fields with demo values.
4. Keep writing, migrations and deduplication outside `interface/`.
5. Agree on startup endpoint/configuration without adding dependencies to `pyproject.toml` or `uv.lock` from this chat.

## Current verified contract

- `GET /api/dashboard`: portfolio/read model JSON.
- `GET /api/control-surface`: observation of modules, runtime, non-sensitive configuration and events; does not apply changes.
- `GET /api/health`: process state and `read_only` flag.
- No POST/PUT/PATCH/DELETE endpoint.
- `source: "not connected"` and `freshness: "not available"` indicate the case without DB.

## Limits

The stdlib server is a local development adapter, not a persistent deployment. It does not verify broker authentication, does not send orders and does not declare live financial data.
