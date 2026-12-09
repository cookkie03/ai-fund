# Brief: News page

Luca's decisions of 2026-11-24, which complete the one of 2026-11-20 (wiki `system/interface/frontend-module.md`: «News: the agents' news environment, with the same tools: Luca reads, filters, selects and sends news to the agents»). Page branch: **`notizie-frontend`** (backend and frontend together, PR to `main` with green CI).

## What it is

`/notizie` is the same news environment the agents use, opened to Luca as a colleague: the same sources, saved in the Runtime DB, read by the agents with their tools and by Luca in the page. Luca reads, filters, sees which agents have used a news item and forwards it to whoever must weigh it.

## Decisions

1. **Sources: all of them.** Alpaca (as today), **RSS feeds** that Luca adds and removes, **OpenBB** (company and world news), **macro and earnings calendar** (CPI, FOMC, earnings). A single ingestion in the Runtime for agents and page; every news item carries source and provider.
2. **Sending: forward with a note.** Luca chooses an agent or a ticker (it goes to the ticker agent `ticker:<SYM>`), adds a note of his own; the news item arrives in the recipient's chat as an opinion to weigh, not as an order.
3. **Layout: stream + reader + usage.** Filterable stream (ticker, theme, source, provider, portfolio/watchlist, search), reader on the right, and for each news item the usage trace: which agents read, cited or received it, with links to the cycle and the chat. Macro/earnings calendar next to the stream.
4. **No LLM summary in the page.** Read-only; for a summary Luca asks the Bridge. Deterministic ticker labels, no continuous LLM costs.

## Rules that do not change

Single-writer Runtime, commands with `Idempotency-Key` and `X-Actor`, events in the same transaction; news items are observations, not scores; Luca's opinion is an opinion the agents weigh; no paper/live distinction.

## Out of scope for now

Automatic summaries or sentiment scores, social (X, Reddit), push notifications, paywalls and full-text scraping beyond what the source provides.
