# Office: operating guide

How to run the agents and intervene. Everything here is also in the cockpit; the terminal commands are those of [external-agents.md](external-agents.md).

## 1. Run it

In development (see the [README](../README.md#development)):

```bash
cd server
npm run dev
```

On a home server with Docker: [deployment.md](deployment.md). Accounts, keys and settings: [configuration.md](configuration.md).

## 2. Approval modes

The setting `approval_mode` of each account, changed in Settings and applied by restarting the account. The factory default is `auto`.

- `auto`: an accepted order that passes the Risk Gate goes to the broker.
- `manual`: it waits for you. Approve or reject it in the cockpit, or:

  ```bash
  node server/src/main.ts command approve_order '{"order_id":12,"confirm":true}' --yes
  node server/src/main.ts command reject_order '{"order_id":12,"reason":"Market volatility too high"}' --yes
  ```

Sells of the Portfolio Manager, partial ones included, do not ask you unless this setting says so.

## 3. Halt and resume

```bash
node server/src/main.ts command halt '{"confirm":true}' --yes                      # halt and cancel working orders
node server/src/main.ts command halt '{"confirm":true,"cancel_open":false}' --yes  # halt, leave the orders
node server/src/main.ts command resume '{"confirm":true}' --yes
```

What the halt does with each order:

- **Buys and manual closes**, also with an uncertain outcome (`submitting`): looked up at the broker and cancelled. The status changes only when the broker confirms; an order that filled first is recorded as filled, and the filled part of a cancelled order stays in the trade.
- **Portfolio Manager sells that moved a take profit**: the original target goes back in place; the stop never moves.
- **Stop and target of an open position**: untouched.
- **An order not found, or a broker that does not answer**: the order stays as it is, the Inbox says so, and every broker sync tries again until the resume, also after a restart.
- **Shares left without a stop** (a cancelled manual close, a buy filled in part): the Inbox shows a warning with ticker and quantity. The program does not place a new stop. It looks only at the orders it placed, so a stop you set by hand on Alpaca does not count.

All halts, commands and order changes are recorded in the append-only `events` table and in the inbox.

## 4. The Assistant (Bridge)

The agent you talk to (`server/src/bridge/`).

- A message starts a turn in the background. Turns of one conversation run one after the other; `bridge_stop` asks the running one to stop.
- A turn has at most 10 model replies. Spending per day is capped by the agent's **Daily budget** setting (10 USD by default); when it is used up the conversation says so.
- It reads portfolio, orders, trades, dossiers, agent chats, tool logs, annotations and indicators, and can write to other agents.
- Changes that do not move money run at once. Capital actions (orders, positions, exits, proposals, halt, limits) are saved as `pending` with a preview and run only when you confirm them (`bridge_action_decide`).
- The home briefing is a list of what changed, plus a short summary written by the model and saved in the database.
