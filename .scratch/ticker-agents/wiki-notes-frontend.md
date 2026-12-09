# Ticker agents and ticker card: frontend wiki notes

Branch: `claude/ticker-agents-frontend-df5ea6` (not merged). Backend expected: `ticker-agents-backend` (not yet existing at the time of the work).

## What to register in the wiki

- **Two-level Office.** The page reads left to right like the agent graph: PM + "Waiting for PM" queue → Ticker Desk (one `ticker:<SYM>` agent per row, "reports to PM") → specialists "called by ticker agents". Hover on a ticker row lights the specialists working on it, and vice versa. Filters: All, Under analysis, Waiting for PM, In portfolio, Inactive; search above 10 rows; density up to 40 tickers with container queries.
- **Ticker agents as authors.** `author("ticker:NVDA")` → "Agent NVDA", monogram = ticker, single porcelain colour `--author-ticker` (colour remains core team identity).
- **Proposal queue and Luca's decision.** Rows in waiting order; "Decide" opens "Decide instead of PM" (Accept/Auto-defer/Reject/Ask, mandatory reason, resize for Accept, date for Auto-defer). Sends `decide_proposal` with `confirm:true`. Halt disables Accept. Risk Gate remains sovereign.
- **Agent view.** For ticker agents: strong link "Card SYM" and card strip (version, status, direction, conviction, stale facts). For PM: proposal queue above tool stream; on phone "Proposals" tab. Multiple chats, expandable tools, write, assign task, costs/tokens unchanged.
- **Ticker card `/ticker/:symbol`.** Mosaic: header (price, sector, card status and version, ticker agent and status, position if invested, links Chart/Chat/Portfolio, signature legend), Thesis + Proposal and Risk Gate (stop-entry-target scale, rules), five specialist tiles (stale and superseded facts recede but remain readable), Decision history, Lessons, Luca notes (composer `add_dossier_note`), Versions. Signatures: hover/pin on an author highlights their facts. Phone: "decision first" order, sticky section index.
- **Card link.** Chart header (symbol) and watchlist rows in Terminal; desk, queue and agent view in Office. Portfolio: link to add when `portafoglio-frontend` branch is merged.
- **Honest states.** Loading, endpoint not exposed (names the endpoint), missing card (ask PM to follow ticker), empty card, no ticker agent (asserted only if card read exists), stale facts, proposal blocked by Risk Gate, Halt, Runtime unreachable (writes disabled).

## Adapters awaiting the backend (contract names, verbatim)

| Read/command | Frontend file | State without backend |
|---|---|---|
| `GET /v1/read/agents` fields `kind`, `ticker`, `supervisor` | `features/office/api.ts` (`normalizeAgent`) | fallback from `ticker:` name prefix; desk "not exposed" |
| `GET /v1/read/dossier?ticker=` | `features/dossier/api.ts` `fetchDossier` | "Will appear when Runtime exposes GET /v1/read/dossier" |
| `GET /v1/read/dossier_history?ticker=&limit=` | `fetchDossierHistory` | Versions tile names the endpoint |
| `GET /v1/read/proposals?status=&ticker=&limit=` | `fetchProposals` | queue names the endpoint |
| `GET /v1/read/dossiers?limit=` | `fetchDossiers` | desk names the endpoint |
| `add_dossier_note {ticker, text}` | `pages/ticker/tiles.tsx` `NotesTile` | Runtime refusal shown verbatim |
| `decide_proposal {proposal_id, action, reason, confirm:true, sizing_fraction?, next_check_date?}` | `features/dossier/decide-proposal.tsx` | **frontend-proposed payload**, see bottom of `handoff-backend.md` |
| SSE `dossier.updated`, `proposal.submitted`, `proposal.decided`, `agent.status` | `lib/runtime/sse.ts`, `provider.tsx` (`keysFor`) | invalidate dossier, dossier_history, dossiers, proposals, agents |

## Development

- Fixtures only in dev server: `COCKPIT_TICKER_FIXTURES=1` (12 tickers) or `=dense` (40), plugin `frontend/dev/ticker-fixtures.ts`; header `X-Dev-Fixture`. Don't enter production build (verified on `dist/`).
- Startup: `COCKPIT_TICKER_FIXTURES=1 COCKPIT_PORT=5179 COCKPIT_RUNTIME_URL=http://127.0.0.1:8771 npx vite` from `frontend/`, synthetic Runtime `uv run python scripts/dev_cockpit_server.py --port 8771 --db data/dev-cockpit-ticker-fe.db`.
- Impeccable surface briefs copied in `.scratch/ticker-agents/surfaces/`.
