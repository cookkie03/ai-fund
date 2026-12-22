# Security

Who can use the engine, and how.

## Tokens for programs

Programs send `Authorization: Bearer <token>`. The engine creates two token files in the data directory (`/data` in the container) at its first start, readable only by their owner.

| File | For | Allows |
|---|---|---|
| `internal-token` | the `ai-fund` command inside the machine | everything, including orders |
| `read-only-token` | external agents and scripts | GET requests, event stream included |

A missing or unknown token gets `401`. The read-only token on any other method gets `403` with `This token is read-only`.

What the read-only token can see: positions, orders, chats, prompts and settings. Broker, LLM and vendor keys are never returned by any route, only their last 4 characters. Give it only to programs you trust with that information.

A GET never changes accounts, orders or settings. Two reads need a note:

- the briefing shows only a summary that was already written, because writing a new one spends the Bridge's LLM budget;
- prices and indicators can refresh the market data cache, as when the cockpit opens a chart, so they can use the data vendor's quota.

To replace a token, delete its file and restart the engine: it creates a new one, and the old one stops working.
