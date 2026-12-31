# AI Fund

A small office of AI agents that follows US stocks, argues about them and trades through your [Alpaca](https://alpaca.markets) account. You watch the work, and join it, from the browser.

The agents, driven by the language model you choose, propose and decide. Ordinary tested code calculates the size and prices of each order, checks the risk limits and talks to the broker.

**[Try the demo](https://cookkie03.github.io/ai-fund/)**: invented data, nothing to install, no broker behind it.

![Markets page: a price chart with the drawings of the agents and yours, the shared watchlist and the open orders](docs/images/cockpit-markets.png)

*Every image on this page shows invented data, not trading results.*

## Read this before using it

- **It can trade real money.** AI Fund trades on whatever Alpaca address you enter, paper or live, and does not stop you from choosing live. Start with a paper account.
- **It does not ask before each order.** By default an order that passes the risk limits goes straight to the broker. To approve each one yourself, choose **You approve every order** in **Settings → Accounts**, then restart the account there.
- **It starts working by itself.** A new account begins with ten large US companies in its watchlist.
- **Language models make mistakes and cost money.** The risk limits can block an order but cannot make a decision good. The daily limit in dollars covers only the Assistant, so set a spending limit with your model provider too.
- **It is young, personal software.** Automatic tests use an invented broker and model. There is no proof that it makes money, and nothing here is financial advice.

## How it works

1. **Something calls the agents**: a price move, upcoming earnings, a check they planned, or a request from you.
2. **They study the stock.** One agent leads the work on that stock and asks five analysts: market, sentiment, technical, fundamental and risk.
3. **The Portfolio Manager decides**: accept the proposal, postpone it, reject it or ask for more.
4. **The Risk Gate checks an accepted order.** It is plain code, not an agent, and it can only block. You can change its limits or switch them off.
5. **The order goes to Alpaca** with an entry price, a target and a stop loss. When the trade closes, an agent writes what it learned.

**Halt**, at the top of every page, blocks new orders and cancels every order still working at the broker, sells included. An order that cannot be cancelled at once is tried again until you resume, and the Inbox says so. It does not sell what you already own: the stop and target that protect a position stay. If the cancelled order was a sale you had asked for, its shares are left without a stop, and the Inbox tells you which ones.

**Orders stay valid until they are cancelled.** A buy that has not been filled ends at the next scheduled check of its ticker, when the Portfolio Manager decides again. If a position has no stop at the broker, for example because an old one-day order expired, the Inbox warns you once: the engine does not place a new stop by itself.

| The decisions waiting for you | The agents at work and their cost |
|---|---|
| ![Decisions page with orders to approve or reject](docs/images/cockpit-decisions.png) | ![Agents page with the state and cost of each agent](docs/images/cockpit-agents.png) |

## Install

You need Docker with Compose 2.24 or later, Git, an Alpaca account and a model service with an OpenAI-compatible API, for example [OpenRouter](https://openrouter.ai).

```bash
git clone https://github.com/cookkie03/ai-fund.git && cd ai-fund
docker compose up -d --build --wait
```

The first build takes several minutes. Then open <http://127.0.0.1:3000>:

1. Choose a password.
2. In **Settings → Accounts** press **Add account**, then **Paper**, and enter the keys of your Alpaca paper account.
3. Edit the account and add the address, model and key of your model service.
4. Press **Restart to apply**. The agents start to work.

Keys are saved encrypted on your computer, and the cockpit is reachable only from it. [Deployment](docs/deployment.md) explains updates, backups and restore; [Security](docs/security.md) explains the login, a forgotten password and access from your phone.

## Development

You need Node.js 26, on Linux, macOS or WSL. The server and the pages are two folders, each with its own packages.

```bash
(cd server && npm ci)
(cd frontend && npm ci)
cd server
npm run dev -- --synthetic   # invented data: no broker, no model, no keys
npm run dev                  # the real program, with your accounts
```

One command starts program and cockpit and `Ctrl+C` stops both. Open <http://127.0.0.1:5174> and choose a password. The two modes keep separate data: `var/synthetic/` (written again at every start) and `var/`. If a port is busy, set `AI_FUND_API_PORT` or `COCKPIT_PORT`.

Before a pull request:

```bash
cd server && npm run typecheck && npm test
cd ../frontend && npm run build && npm run e2e   # browser tests, see docs/frontend.md
```

[AGENTS.md](AGENTS.md) has the rules for contributing, for people and coding agents.

## Documentation

| To | Read |
|---|---|
| Install, update, back up, restore | [Deployment](docs/deployment.md) |
| Know who can access it, and how | [Security](docs/security.md) |
| Change accounts, keys and settings | [Configuration](docs/configuration.md) |
| Use it from the command line, Claude Code, Codex or a script | [External agents](docs/external-agents.md) |
| Understand the code | [Architecture](docs/architecture.md) and [Glossary](GLOSSARY.md) |
| Know why it is built this way | [Decision records](docs/adr/) and the [project wiki](wiki/overview.md), in Italian |

## Licence

No licence has been chosen yet: you can read the code here, but there is no permission to reuse it.
