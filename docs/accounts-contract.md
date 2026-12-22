# Accounts API contract (shared by backend and frontend tasks)

All routes need the browser session cookie or a Bearer token (`runtime/http.py`, `storage/auth.py`):
the internal one, or the [read-only one](security.md#tokens-for-programs) for GET requests. Secrets are WRITE-ONLY: responses never contain a key,
only `*_last4` / `*_set`.

## Account object

```json
{
  "id": "acc_1",
  "name": "Main",
  "status": "running | stopped | needs_setup | error",
  "status_detail": "string or null (human readable, e.g. 'Missing broker secret key')",
  "missing": ["broker_key", "broker_secret", "broker_url", "llm_endpoint"],
  "pending_restart": false,
  "runtime_base": "/acct/acc_1",
  "broker": {"kind": "alpaca", "url": "https://paper-api.alpaca.markets", "key_last4": "4R4Q", "secret_set": true},
  "llm_endpoints": [
    {"name": "openrouter", "base_url": "https://openrouter.ai/api/v1", "model": "openrouter/free", "key_last4": "b902", "is_default": true}
  ],
  "vendor_credentials": [{"field": "fmp_api_key", "vendor": "fmp", "last4": "a1b2"}],
  "custom_keys": [{"name": "my_key", "last4": "1234"}],
  "created_at": "ISO-8601 UTC"
}
```

`missing` lists what prevents the account from running. `pending_restart` is true when config
changed after the account's runtime started. `runtime_base` is the prefix under which the
account's existing runtime API lives: e.g. `GET /acct/acc_1/v1/health`,
`GET /acct/acc_1/v1/read/positions`, `GET /acct/acc_1/v1/events` (SSE),
`POST /acct/acc_1/v1/commands/<name>` — exactly the routes that exist today under `/v1/...`.

## Routes

| Method | Path | Body | Result |
|---|---|---|---|
| GET | `/v1/accounts` | – | `[Account]` |
| POST | `/v1/accounts` | `{name, broker_url, broker_key, broker_secret}` (key/secret optional) | `Account` (201) |
| PATCH | `/v1/accounts/{id}` | any of `{name, broker_url, broker_key, broker_secret}` | `Account` |
| DELETE | `/v1/accounts/{id}?confirm=true` | – | `{ok: true}`; stops the runtime, keeps its DB file on disk |
| PUT | `/v1/accounts/{id}/llm_endpoints/{name}` | `{base_url, api_key?, model?, is_default?}` | `Account` |
| DELETE | `/v1/accounts/{id}/llm_endpoints/{name}` | – | `Account` |
| PUT | `/v1/accounts/{id}/vendor_credentials/{field}` | `{value}` | `Account` |
| DELETE | `/v1/accounts/{id}/vendor_credentials/{field}` | – | `Account` |
| PUT | `/v1/accounts/{id}/custom_keys/{name}` | `{value}` | `Account` |
| DELETE | `/v1/accounts/{id}/custom_keys/{name}` | – | `Account` |
| POST | `/v1/accounts/{id}/restart` | – | `Account` (after the runtime was rebuilt, or with status error/needs_setup) |
| POST | `/v1/accounts/{id}/test` | `{target: "broker" \| "llm:<name>" \| "vendor:<vendor>"}` | `{ok: bool, detail: string}` |
| GET | `/v1/accounts/vendors` | – | `[{vendor, fields: [{name, required: bool}], commands: int}]` — ALL OpenBB credential fields grouped by vendor (from the OpenBB catalog at runtime), plus a group `vendor: "other"` for fields not mapped to any vendor |

Errors: 404 unknown account/endpoint, 409 duplicate account name or custom-key name reserved
(ALPACA_*, LLM_*, AI_FUND_*, legacy TRADING_AGENT_*, OPENBB_*), 422 validation (`detail` string).
Account names: 1-60 chars, unique. Custom key names: `^[A-Za-z][A-Za-z0-9_]{0,63}$`.

Legacy: the old un-prefixed runtime routes (`/v1/health`, `/v1/read/...`, `/v1/events`,
`/v1/commands/...`) keep working and point to the FIRST running account (CLI compatibility).
