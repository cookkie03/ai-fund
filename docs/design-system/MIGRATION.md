# Migration to the AI Fund Design System

Plan agreed with the user on 2026-12-05: every page is drawn and accepted, so the UI moves to `src/ds` in **one pull request**. Typecheck and build pass at every commit.

## Why one step

The old stylesheet (`src/index.css`) and the DS theme (`src/ds/theme/index.css`) define the same variables with different meanings: `--background`, `--accent`, `--border`, `--radius` and about 60 more. The two cannot be loaded together. So the switch happens in one move:

1. `main.tsx` loads the DS theme.
2. Every route renders a new page built from `@/ds`.
3. The legacy UI is deleted.

## What stays

- **Data layer, unchanged**: `src/lib/runtime/*` (client, SSE, provider, hooks) and `src/features/*/api.ts`, `hooks.ts`, `types.ts`. Pages read through the same hooks and send the same commands.
- **Helpers**: `src/lib/format.ts`, `market.ts` and `orders.ts`. Their texts move to English.
- **Chart engine**: `features/chart/chart-state.ts` and the lightweight-charts view. It is wrapped as the DS `TVChart` block; the chart's own styling is never changed.

## What goes

- `src/components/ui/*` (old shadcn copy), `src/components/{author-chip,collapsed-rail,gutter,panel-tabs,tile}.tsx`
- `src/shell/*` (rail, top bar, inbox, status, bridge panel)
- `src/pages/*` (assistente, terminal, ufficio, portafoglio, configurazioni, notizie, ticker, pending)
- `src/index.css`
- The per-author colours in `src/lib/authors.ts`: the author sign lives only in `ds/identity/agent-avatar.tsx`
- The UI pieces in `features/*` (`*.tsx` that render, such as bridge thread, composer and action card, dossier parts, news forward). They are replaced by DS blocks; their logic moves into hooks.

## Routes (English, DECISIONS §6)

| New | Replaces | Page |
| --- | --- | --- |
| `/` | `/` (Assistente) | Home |
| `/portfolio` | `/portafoglio` | Portfolio |
| `/decisions` | — | Decisions |
| `/instrument/:symbol` | `/ticker/:symbol` | Instrument |
| `/markets` | `/terminale` | Markets |
| `/agents`, `/agents/:agent` | `/ufficio`, `/ufficio/:agent` | Agents, Agent detail |
| `/assistant` | `/assistente` | Assistant |
| `/news` | `/notizie` | News |
| `/settings/:section?` | `/configurazioni/...` | Settings |

The old paths redirect to the new ones.

## Shell (DECISIONS §2, §13, §14)

- **`AppShell`**: the DS `Sidebar` (inset variant) and an inset main area with the `TopBar`. Only the page content scrolls.
- **`TopBar`**: sidebar toggle, breadcrumb, search (⌘K), freshness, market clock, notifications popover, Halt, and the Assistant panel toggle in the right corner. The TopBar goes compact when the panel is open.
- **`AssistantPanel`**: right panel, resizable 320–560 px, remembered, ⌘J; a full-height sheet on phone.
- **Phone**: `MobileTopBar` and `MobileTabBar`. Every dialog and popover becomes a bottom sheet.

## New blocks added to `src/ds/blocks`

The drawings need these blocks. Each one is built once and shared:

- **Notifications**: `NotificationsPopover`
- **Assistant**: `AssistantPanel` (thread, trace, attachments, composer with model and effort)
- **Capital dialogs**: `SellDialog`, `ExitsDialog`, `OrderDialog`
- **Alerts and analysis**: `AlertsDialog`, `AgentAnalysis`
- **Chart**: `TVChart` (toolbar + lightweight-charts + signed drawings)
- **Timelines and queues**: `Timeline`, `RunningNow`, `QueueTable`
- **Shared**: `NeedsYouList`, `DecisionSheet`, `PeriodBar`

## Order of work

1. **Foundation**: theme, router and redirects, `AppShell`, `TopBar`, notifications, Assistant panel.
2. **Home** → **Portfolio** → **Decisions** → **Instrument** → **Markets** → **Assistant** → **Agents** and **Agent detail** → **News** → **Settings**.
3. Delete the legacy UI.
4. Final checks: `npm run typecheck`, `npm run build`, the backend tests in CI, and a screenshot of every page.

## Rules while migrating

- Pages only compose `@/ds` and use layout utilities. Colours, radii, type sizes and shadows come from components.
- Text sizes stay on the DS type scale: balance 36, page title and figure 24, section 16, body and label 14, caption 12.
- Colour only for up/down (with sign or arrow) and attention.
- No Radix; Lucide icons through `@/ds/icons`.
- The UI speaks to the user ("you"), never by name (§8e).
- Backend gaps found while wiring (for example `open_risk`, the activity feed, the decision register) stay as visible empty or "not exposed yet" states. They are listed on the project board, not faked.
