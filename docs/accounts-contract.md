# Accounts API contract (shared by backend and frontend tasks)

All routes need the browser session cookie or the internal Bearer token (existing auth in
`runtime/http.py` / `storage/auth.py`). Secrets are WRITE-ONLY: responses never contain a key,
only `*_last4` / `*_set`.

## One login = one account

A user is bound to exactly one account (`users.account_id`). A session resolves to that account,
exposed as `username` / `account_id` by `GET /v1/auth/status`. The internal Bearer token is an
admin: it is not scoped and sees every account.

Session requests are scoped as follows:

- `GET /v1/accounts` returns only the caller's account.
- Every `/v1/accounts/{id}...` route returns 404 for an id that is not the caller's. `POST
  /v1/accounts` returns 403: a second account requires a new sign-up.
- `/acct/{id}/v1/...` returns 404 for an id that is not the caller's.
- The legacy `/v1/...` runtime routes resolve to the caller's account runtime (503 with the
  account status when it is not running), not to the first running account.
- `DELETE /v1/accounts/{id}` by its owner also deletes the account's users and sessions and logs
  the caller out. The account DB file stays on disk.
- Existing users without `account_id` are bound at startup to the first account (lowest id).

## Auth routes

| Method | Path | Body | Result |
|---|---|---|---|
| GET | `/v1/auth/status` | – | `{setup_required, authenticated, username?, account_id?}` (`username`/`account_id` only when authenticated) |
| POST | `/v1/auth/signup` | `{username, password, account_name, broker_url, broker_key, broker_secret}` | `{ok: true, account_id}`; creates the account and its user, starts the account, sets the session cookie. Rate-limited like login |
| POST | `/v1/auth/login` | `{username, password}` | `{ok: true}` + session cookie. Missing `username` means `admin` (CLI/back-compat). Wrong credentials → generic 401 `Invalid username or password` |
| POST | `/v1/auth/logout` | – | `{ok: true}` and clears the cookie |
| POST | `/v1/auth/password` | `{current_password, new_password}` | `{ok: true}` (authenticated) |
| POST | `/v1/auth/setup` | `{password}` | Back-compat: creates user `admin` bound to the first account when one exists |

Sign-up validation: username 3–40 chars `^[A-Za-z0-9_.-]+$` and case-insensitive unique;
password ≥10 chars; account name 1–60 chars and unique. A broker key already registered by any
account returns 409 `This broker account is already registered` (decrypted comparison only,
values are never returned or logged).

## Account object

```json
{
  "id": "acc_1",
  "name": "Principale",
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
(ALPACA_*, LLM_*, TRADING_AGENT_*, OPENBB_*), 422 validation (`detail` string).
Account names: 1-60 chars, unique. Custom key names: `^[A-Za-z][A-Za-z0-9_]{0,63}$`.

Legacy: the old un-prefixed runtime routes (`/v1/health`, `/v1/read/...`, `/v1/events`,
`/v1/commands/...`) keep working. A session goes to its own account's runtime; the internal
Bearer token (CLI compatibility) goes to the first running account.
