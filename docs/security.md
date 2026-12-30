# Security

Who can use the engine, and how.

## Login to the cockpit

At the first visit the cockpit asks for a password of at least 10 characters. Until it is set, whoever opens the page first chooses it, so do this before allowing access from other devices.

| Protection | How it works |
|---|---|
| Password | Only a salted scrypt hash is saved |
| Session | A random cookie, unreadable by scripts and not sent from other websites. The database keeps only its hash |
| Expiry | 30 days without use, or logout. An open event stream closes within 15 seconds of the end of its session |
| Wrong passwords | 5 attempts per minute for each address. Behind Docker or a proxy all devices share one address, so they share the limit |
| Requests from other websites | Refused when the `Origin` of the browser is not the address of the cockpit (CSRF) |
| Server checks | Every `/v1` and `/acct` route needs a session or a token, except `/v1/auth/*` (the login itself). `/healthz` and the files of the cockpit page are public |

**Forgotten password.** Whoever controls the computer can reset it: a file named `reset-password` in the data directory is read at the next start, which deletes the password and all sessions, then the file. The cockpit then asks for a new password:

```bash
docker compose exec engine touch /data/reset-password && docker compose restart engine
```

## Access from other devices

Compose publishes the cockpit only on `127.0.0.1`: other devices cannot reach it. Do not change this to `0.0.0.0` and do not open a port on the router: over plain HTTP the password would travel readable.

The suggested way is [Tailscale Serve](https://tailscale.com/kb/1312/serve), installed on the computer that runs Docker. It gives an HTTPS address that only your own devices can open:

```bash
tailscale serve --bg 3000            # prints https://<computer>.<tailnet>.ts.net
tailscale serve status
tailscale serve --https=443 off      # stop
```

Do not use `tailscale funnel`: it publishes the page on the whole Internet. The cockpit still asks for its password. A second factor is not built in: turn it on in the account you use to log in to Tailscale.

With another HTTPS proxy, keep the original `Host` header and send `X-Forwarded-Proto: https`. Without the first the cockpit refuses every change, without the second the cookie is not marked as HTTPS only.

## OmniRoute

[OmniRoute](https://github.com/diegosouzapw/OmniRoute) is a separate program with its own login. **This repository cannot protect it**, and the cockpit never shows it or its provider keys to the browser. If you use it as LLM endpoint, set these in the `.env` of OmniRoute ([reference](https://github.com/diegosouzapw/OmniRoute/blob/main/docs/reference/ENVIRONMENT.md)):

```bash
REQUIRE_API_KEY=true          # default false: anyone who reaches the port can use your providers
INITIAL_PASSWORD=...          # its dashboard password: do not keep the published example value
AUTH_COOKIE_SECURE=true       # only when you open its dashboard over HTTPS
```

Keep its ports on `127.0.0.1` (`APP_BIND_HOST`, the default of its Compose file), create a key in its dashboard and enter it in **Settings → Accounts** as the key of the LLM endpoint. To check, this must answer `401`:

```bash
curl -s -o /dev/null -w '%{http_code}\n' -X POST http://127.0.0.1:20128/v1/chat/completions \
  -H 'Content-Type: application/json' -d '{}'
```

## Tokens for programs

Programs send `Authorization: Bearer <token>`. The program creates two token files in the data directory (`/data` in the container) at its first start, readable only by their owner.

| File | For | Allows |
|---|---|---|
| `internal-token` | the command line on this machine, for `command` | everything, including orders |
| `read-only-token` | the command line's reads, external agents and scripts | GET requests, event stream included |

A missing or unknown token gets `401`. The read-only token on any other method gets `403` with `This token is read-only`.

What the read-only token can see: positions, orders, chats, prompts and settings, but not the address of the broker. Broker, LLM and vendor keys are never returned by any route, only their last 4 characters.

Agents run inside the program, in the same process as the broker keys (Pi, [ADR 0012](adr/0012-one-language-typescript.md)): they can only use the tools given to them, but a new Pi version must be read before it is installed. Give it only to programs you trust with that information.

A GET never changes accounts, orders or settings. Two reads need a note:

- the briefing shows only a summary that was already written, because writing a new one spends the Bridge's LLM budget;
- prices and indicators can refresh the market data cache, as when the cockpit opens a chart, so they can use the data vendor's quota.

To replace a token, delete its file and restart the program: it creates a new one, and the old one stops working. When `AI_FUND_API_TOKEN` is set, it takes the place of `internal-token`.
