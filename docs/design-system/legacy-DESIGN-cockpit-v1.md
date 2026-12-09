---
name: Trading Agent Cockpit
description: One desk shared by Luca and six trading agents, where every mark is signed.
colors:
  desk: "oklch(0.1 0.004 260)"
  ground: "oklch(0.19 0.007 260)"
  raised: "oklch(0.235 0.009 260)"
  hover: "oklch(0.225 0.008 260)"
  selected: "oklch(0.25 0.014 258)"
  line: "oklch(0.255 0.008 260)"
  line-strong: "oklch(0.33 0.01 260)"
  fg: "oklch(0.94 0.004 255)"
  fg-muted: "oklch(0.74 0.012 255)"
  fg-subtle: "oklch(0.64 0.013 255)"
  fg-faint: "oklch(0.5 0.012 255)"
  accent: "oklch(0.7 0.15 251)"
  accent-strong: "oklch(0.62 0.17 252)"
  up: "oklch(0.8 0.17 152)"
  down: "oklch(0.7 0.19 25)"
  warn: "oklch(0.82 0.14 78)"
  halt: "oklch(0.58 0.2 25)"
  halt-ground: "oklch(0.24 0.06 22)"
  author-luca: "oklch(0.82 0.135 72)"
  author-pm: "oklch(0.74 0.13 302)"
  author-technical: "oklch(0.78 0.11 206)"
  author-market: "oklch(0.8 0.13 138)"
  author-sentiment: "oklch(0.76 0.13 352)"
  author-fundamental: "oklch(0.8 0.075 58)"
  author-risk: "oklch(0.74 0.1 276)"
  author-system: "oklch(0.7 0.01 255)"
  author-ticker: "oklch(0.87 0.022 240)"
  author-bridge: "oklch(0.85 0.085 168)"
typography:
  price:
    fontFamily: "Inter Variable, ui-sans-serif, system-ui, sans-serif"
    fontSize: "1.875rem"
    fontWeight: 600
    lineHeight: "1.25"
    letterSpacing: "-0.025em"
    fontFeature: "\"tnum\" 1"
  title:
    fontFamily: "Inter Variable, ui-sans-serif, system-ui, sans-serif"
    fontSize: "0.8125rem"
    fontWeight: 600
    lineHeight: "1rem"
    letterSpacing: "-0.005em"
  body:
    fontFamily: "Inter Variable, ui-sans-serif, system-ui, sans-serif"
    fontSize: "0.8125rem"
    fontWeight: 400
    lineHeight: "1.2rem"
  data:
    fontFamily: "Inter Variable, ui-sans-serif, system-ui, sans-serif"
    fontSize: "0.75rem"
    fontWeight: 400
    lineHeight: "1.05rem"
    fontFeature: "\"tnum\" 1"
  label:
    fontFamily: "Inter Variable, ui-sans-serif, system-ui, sans-serif"
    fontSize: "0.6875rem"
    fontWeight: 400
    lineHeight: "1rem"
rounded:
  tag: "4px"
  item: "6px"
  control: "8px"
  tile: "12px"
  full: "9999px"
spacing:
  hairline: "1px"
  inset-control: "2px"
  xs: "4px"
  inset-tile: "6px"
  sm: "8px"
  gap: "10px"
  md: "12px"
  lg: "16px"
components:
  tile:
    backgroundColor: "{colors.ground}"
    rounded: "{rounded.tile}"
  button-primary:
    backgroundColor: "{colors.accent-strong}"
    textColor: "{colors.fg}"
    rounded: "{rounded.control}"
    height: "32px"
    padding: "0 12px"
  button-primary-sm:
    backgroundColor: "{colors.accent-strong}"
    textColor: "{colors.fg}"
    rounded: "{rounded.item}"
    height: "24px"
    padding: "0 10px"
  button-ghost:
    textColor: "{colors.fg-muted}"
    rounded: "{rounded.control}"
    height: "28px"
    padding: "0 8px"
  icon-button:
    textColor: "{colors.fg-subtle}"
    rounded: "{rounded.item}"
    size: "28px"
  segmented:
    backgroundColor: "oklch(0 0 0 / 0.3)"
    rounded: "{rounded.control}"
    padding: "2px"
  segmented-item-active:
    backgroundColor: "{colors.raised}"
    textColor: "{colors.fg}"
    rounded: "{rounded.item}"
    height: "24px"
  author-avatar:
    backgroundColor: "{colors.author-technical}"
    textColor: "{colors.desk}"
    rounded: "{rounded.full}"
    size: "20px"
  badge:
    rounded: "{rounded.tag}"
    height: "20px"
    typography: "{typography.label}"
  list-row-selected:
    backgroundColor: "{colors.selected}"
    rounded: "{rounded.item}"
  popover:
    backgroundColor: "{colors.raised}"
    rounded: "{rounded.tile}"
    padding: "6px"
---

# Design System: Trading Agent Cockpit

## Overview

**Creative North Star: "The Signed Desk", Legend edition**

The cockpit is a professional trading terminal for one human who supervises autonomous agents. It follows the category standard (Robinhood Legend and TradingView for the market surfaces, VS Code for the workspace, Linear and Raycast for the controls) executed with full craft, and adds one idea the category lacks: every mark on the desk carries its author. Chart lines, watchlist rows, orders, analyses and messages are signed by Luca or by one of the agents, with a colour and a two-letter monogram that are the same everywhere.

The page is a near-black desk carrying rounded graphite tiles: watchlist, chart, activity, orders, Bridge. The gaps between tiles are the only separators, and they double as resize handles. Every tile around the chart can be hidden and resized like VS Code's side bar, secondary side bar and panel. Colour is spent on meaning only: market direction, the one accent for selection and primary action, warnings, Halt, and authorship.

**Key Characteristics:**
- Near-black desk, graphite tiles separated by 10 px gaps; no hairlines between regions.
- One price per screen leads at 30 px; everything else stays 11 to 13 px.
- A four-step radius scale that nests concentrically (tile 12, control 8, item 6, tag 4).
- Authors are filled round avatars; the chart can show, hide and highlight marks per author.
- Motion marks state and arrival: tiles slide in when shown, controls press, price cells flash.
- Freshness is always visible: Live, Connection, Stale data with age, Runtime unreachable.

## Colors

### Primary
- **Azure** (`accent`, `accent-strong`): focus ring, primary buttons (Approve), the resize line under the pointer. Never used for market direction.

### Neutral
- **Desk** (`desk`): the shell background: top bar, rail, gaps between tiles.
- **Ground** (`ground`): every tile: chart, watchlist, activity, orders, Bridge. The step from desk to ground is the main depth cue.
- **Raised** (`raised`): popovers, menus, dialogs, the active thumb of a segmented control.
- **Hover / Selected** (`hover`, `selected`): row and control states; selected carries a trace of the accent hue and a 1 px inner highlight.
- **Lines** (`line`, `line-strong`): rare hairlines inside a tile (between activity sections, dialog parts); strong for input borders.
- **Text ramp** (`fg`, `fg-muted`, `fg-subtle`, `fg-faint`): primary text, secondary text, labels and metadata, decoration only.

### Semantic
- **Up / Down** (`up`, `down`): price change, P&L, buy/sell side, take profit and stop loss lines. The day change sits on its soft tint as a tag.
- **Warn** (`warn`): stale data, pending approval, low R:R, the pending count on the hidden orders toggle.
- **Halt** (`halt`, `halt-ground`): the top bar and a banner tile while trading is halted.

### Authors
- **Luca** amber, **Portfolio Manager** violet, **Technical** cyan, **Market** lime, **Sentiment** pink, **Fundamental** sand, **Risk** indigo, **System** grey, **Bridge** mint (`author-bridge`). Each author colour appears only on that author's marks: avatar, chart drawings and their labels. **Ticker agents** (`ticker:<SYM>`) share one porcelain colour (`author-ticker`): they are many and alike, so the monogram is the ticker itself (full symbol on 36 px seats) and colour stays the core team's identity.

### Named Rules
**The Meaning-Only Rule.** Every saturated pixel means something: direction, selection, warning, Halt or author. A colour that only decorates is removed.

**The Faint Rule.** `fg-faint` is for separators and decoration, never for text a person must read. Readable metadata uses `fg-subtle` or stronger.

## Typography

**Font:** Inter Variable (self-hosted via @fontsource-variable/inter), system sans fallback.

### Hierarchy
- **Price** (600, 30 px, -0.025em, tabular): the selected instrument's last price in the chart header; 22 px on phones. One per screen.
- **Title** (600, 13 px, -0.005em): tile titles, the symbol above the price, dialog titles at 16 px.
- **Body** (400, 13 px / 1.2rem): analyses, messages, decisions.
- **Data** (400, 12 px / 1.05rem, tabular numerals): table cells, prices, quantities, timestamps.
- **Label** (400, 11 px / 1rem): column headers, metadata, legends, segmented items at 12 px medium.

### Named Rules
**The Tabular Rule.** Every number that can change or be compared uses `tnum` (`.num`), right-aligned in tables. Formats are Italian (`1.234,56`, `−2,07%`) with grouping always on; money is `$` prefixed.

**The One Price Rule.** Only the chart header's price is large. Watchlist prices, equity and table figures stay at data size so the eye lands on the instrument in focus.

## Layout

Desktop (1440 x 900): a 56 px icon rail and a 48 px top bar on the desk, then the workspace of tiles with 10 px gaps:
- **Side bar** (watchlist, 272 px, 220 to 420): left, full height.
- **Chart** (fills the centre): a 68 px header with symbol, price and day change, then timeframe, indicators and drawing tools as segmented groups.
- **Secondary side bar** (activity, 312 px, 264 to 460): right of the chart, tabs Agents and Drawings.
- **Panel** (orders, 240 px, 132 to 520): under chart and activity.
- **Bridge** (340 px): the mini Bridge, a tile on the far right from 1280 px, a sheet below that; it starts open from 1600 px. Not shown on the Assistant, which is the Bridge at full size.

### Named Rules
**The VS Code Rule.** Every tile around the chart can be hidden and resized. Toggles live in the top bar (solid icon while the tile is shown, dashed while hidden) and as a close button in each tile header, with the VS Code shortcuts: Ctrl/⌘ B watchlist, Ctrl/⌘ Alt B activity, Ctrl/⌘ J orders. Dragging a gap resizes the tile next to it, arrow keys step 16 px (48 with Shift), double click restores the default. Sizes and visibility persist per browser (`cockpit.layout`). When the orders tile is hidden and orders wait for approval, the toggle carries a warn count. Below 1280 px the activity tile starts hidden unless a saved layout says otherwise. A hidden side or bottom tile leaves a **collapsed rail** in its place (see Components), so it can be reopened with the pointer as well as the shortcut, on every page that uses the shell layout (Terminal, Office agent view, Assistant).

Phone (under 768 px): compact top bar, chart at 56 vh, an approval strip when orders wait, then a segmented control (Watchlist, Activity, Orders) over one tile, and a bottom nav for the six pages. Drawing tools are hidden on phones.

Spacing is a 4 px grid with two insets that drive the radius scale: 2 px inside a control, 6 px inside a tile. Rows are 32 px in tables and 80 px in the watchlist.

**Office** (`/office`, `/office/:agent`): the agents' office.
- **Overview** (desktop): a grid of seat tiles (auto-fill, 296 px minimum), the Costs & tokens tile under it, and Recent conversations as a 340 px tile on the right from 1024 px. On phones the seats become one list tile with cost on the right.
- **Agent view** (desktop, from 1024 px): side list (agents, then that agent's chats) left, conversation in the centre, tool calls right. It reuses the shell layout, so Ctrl/⌘ B and Ctrl/⌘ Alt B hide the two side tiles and the gaps resize them. On phones: back link and avatar, a chat selector menu, then Chat and Tool tabs over one tile.

**Assistant** (`/` and `/assistant`, the cockpit's home): Luca's conversation with the Bridge.
- **Desktop** (from 1024 px): Conversations as the left tile (272 px), the conversation in the centre, Live status as the right tile (312 px). It reuses the shell layout like the Office agent view: Ctrl/⌘ B and Ctrl/⌘ Alt B hide the side tiles, the gaps resize them, and the top bar's two toggles read Conversations and Live status here.
- **Centre tile**: 44 px header (title or New conversation, "started …"), the briefing, the thread anchored to the bottom, the composer. On a new conversation the briefing is the full masthead at the top of the thread; once a conversation is open it shrinks to one compact row that expands in place.
- **Phone** (under 1024 px): the conversation full screen with the compact briefing row on top; the list opens as a left sheet from the header, Live status as a right sheet (its button carries the count of actions waiting for confirmation).

## Elevation & Depth

Tonal. The desk-to-ground step separates tiles; there are no borders around them. Inside a tile, the active segmented thumb is `raised` with a 1 px drop shadow and a half-pixel top highlight, and primary buttons carry the same material highlight. Floating layers (popover, menu, dialog, sheet, toast) sit on `raised` with a hairline and a long soft shadow. When the Runtime is unreachable the page content is desaturated and dimmed, the one depth effect tied to state.

## Shapes

### Named Rules
**The Concentric Rule.** A shape nested inside another uses the outer radius minus the inset, so curves stay parallel:
- **Tile 12 px**: tiles, dialogs, sheets (outer edge), popovers and menus.
- **Control 8 px**: buttons, inputs, segmented controls, tab and tool groups, banners, the active rail item.
- **Item 6 px**: anything inset in a tile by 6 px or in a control by 2 px: list rows, table rows, menu items, segmented thumbs, tool buttons, icon buttons, tooltips, 24 px buttons.
- **Tag 4 px**: badges, counts, the day change, keyboard hints.
- **Full circle**: only author avatars and status dots. No other pills.

Radii are tokens (`rounded-tile`, `rounded-control`, `rounded-item`, `rounded-tag`); a raw `rounded-md` or pixel radius is a bug. Chart drawings keep the library's geometric forms.

## Motion

- Tiles slide 10 px and fade in over 260 ms on the settle curve (`cubic-bezier(0.32, 0.72, 0, 1)`) when shown; hiding is instant.
- Buttons and tool buttons scale to 0.94 to 0.97 while pressed; colours change over 150 ms.
- Price cells flash once on change; the status dot pulses only while the stream reconnects.
- Reduced motion collapses every animation and transition to 1 ms, except the price flash, which is a colour fade and carries information.
- A resize drag updates the layout at most once per frame.
- A working agent's status dot breathes in the agent's colour (`.agent-working`, 2.4 s). It is the only looping animation outside reconnects, and it stops when the agent is no longer working.
- Tool blocks and other disclosures open by animating grid rows from 0fr to 1fr over 220 ms on the settle curve (`.expand`); new rows fade up 4 px (`.row-arrive`).

## Components

### Tiles
Ground surface, 12 px radius, `overflow-hidden`. The header is 44 px, no divider: title at 13 px semibold, a count tag, actions on the right ending with the tile's hide button.

### Buttons
Primary (azure, 32 px, 24 px in table rows) is reserved for the one action that commits: Approve, Approve & send, Send. Ghost buttons carry everything else; destructive actions (Halt, Reject confirmation) use the down colour. Disabled is 50% opacity and keeps a tooltip that names why (Trading halted, Runtime unreachable). Icon buttons are 28 px with a tooltip that shows the shortcut in a tag.

### Segmented controls
A sunken track (black at 30%, 2 px inset, 8 px radius) with 24 px items at 6 px radius (32 px under a coarse pointer); the active item is `raised` with a material shadow. Used for timeframe, tile tabs, order scope, drawing tools and the phone tab bar.

### Chips
**Author avatar:** a filled circle (20 px, 18 px in dense rows) in the author colour with the monogram in desk-dark bold text, optional short name, tooltip with full name and channel. **Status badge:** text on the semantic soft tint (Pending approval warn, Executed up, Rejected down, Cancelled neutral), 4 px radius.

### Navigation
Icon rail on the desk with tooltips; the active page is a ground-coloured 8 px square, like a tile seen from the side.

### Tables
Header in label size and `fg-subtle` on the tile surface, no row rules: rows are inset 6 px and light up on hover as 6 px rounded bars; the selected ticker's rows are tinted `selected`. Numbers right-aligned and tabular. Clicking a row selects its ticker on the chart.

### Chart
No grid, solid 1 px crosshair, thin solid drawings with the author's monogram only (the text lives in the Drawings tab), order levels at half opacity, volume at 12%, dotted RSI 70/30 guides at 30%. The legend under the header carries OHLC and indicator values; the symbol is not repeated there.

### Author Layers (signature)
A legend on the chart lists every author with drawings on the current ticker and the count. Click hides or shows that author's marks; hover highlights them and dims the rest. Agents' drawings are locked; Luca's are editable and saved to the Runtime as annotations the agents read.

### Seat tile (Office)
One tile per agent, all of it a link to the agent's view. A 36 px avatar, name and role; the status mark top right; a work line (ticker tag plus what it is doing); the agent's last line in quotes with its ticker; then three meters (Last activity, Cost today, Tokens today). Assign task appears on hover or focus. A field the Runtime does not send is left out, never shown as zero.

### Status mark
A 8 px dot and a word. Working: filled in the author's colour and breathing. Waiting: warn. Idle: hollow ring in `fg-subtle`. Compact form (dot only, tooltip) in dense rows. If the Runtime sends no state, nothing is drawn.

### Side list (Office)
Slack's sidebar inside a tile: Agents as 32 px rows (avatar, name, current ticker, compact status), then Chat of X as two-line rows (topic icon, title, count tag, time; author short name and last line). `#` marks a ticker chat, a speech bubble marks Luca's own chat. Section breaks are spacing, not rules.

### Conversation and composer
Messages group by author within 5 minutes, with a centred day label (Today, Yesterday) and the list anchored to the bottom like a chat. The composer is a raised control: textarea that grows to 6 lines, Enter sends and Shift Enter breaks, keyboard hints as tags, Send as the one primary. A refusal from the Runtime shows verbatim above the field.

### Tool block
A row per tool call in the right tile, newest first with running calls on top: check, spinner or warn icon, tool name in mono, a one-line summary of the parameters (or the error, in warn), duration and time. It opens in place (`.expand`) to show the chat and cycle, Input and Output as mono JSON with Copy, and a note when retention compacted the payload. The tile header says Live, Stopped for X or Connecting… and filters All or Errors.

### Usage
Costs & tokens tile: a period control (Today, 7 days, 30 days), rows with the agent, a share bar in the author colour, calls, tokens in and out, cost, and a total. In the agent view the same data sits behind a ghost trigger (cost and tokens today) that opens a popover. When the Runtime does not expose usage, the control is disabled and the trigger reads Costs n/d.

### Avatars
Author avatars have two more sizes for the office: 28 px (`md`, messages) and 36 px (`lg`, seats).

### Ticker desk (Office)
The office reads left to right as the agent graph: the PM seat with its **Waiting for PM** queue, then the **Ticker desk** (one 40 px row per ticker agent, "reports to PM" from `supervisor`), then the specialists they call on. Rows carry the porcelain avatar, ticker, direction tag, conviction, stale count (history icon + number, warn), state word, proposal tag and age; specialist avatars and cost appear only when the tile is wide enough (container queries). Filters as a segmented control with counts (All, In analysis, Waiting for PM, In portfolio, Inactive), a filter field above 10 rows. Hovering a ticker row lights the specialists working on it and the reverse. Ticker agents fold into one expandable row in Costs & tokens and into a collapsible section of the side list.

### Proposal queue
Oldest first: ticker agent avatar, ticker (link to its dossier), direction, "waiting from X" time, conviction, sizing and R:R (warn under 1.5), and a ghost **Decide**. In the PM's agent view the same queue sits above the tool stream.

### Decide dialog
"Decide instead of the PM": a summary strip (avatar, ticker, direction, conviction, sizing, R:R), a segmented Accept / Postpone / Reject / Ask, a resize field for Accept and a date for Postpone, a required reason, and one primary labelled with the action. Sends `decide_proposal` with `confirm: true`; Halt disables Accept and says why; refusals show verbatim in the dialog.

### Dossier (Ticker instrument)
`/ticker/:symbol` is a mosaic of tiles. A full-width header: symbol over a 30 px price, name, sector and cap; Instrument status with version and who updated it; the ticker agent with its status mark; the position when invested (P&L in up/down); links to Chart, Agent chat, Portfolio; a Halt line when halted; the **Signatures** legend. Then Thesis (7 columns) beside **Proposal & Risk Gate** (5: a stop–entry–target ladder with the current price as an accent diamond, levels, the verdict and every guardrail, Decide as the tile's primary), five specialist tiles (lead fact in body size, older facts smaller; stale facts recede in `fg-muted` with a warn "Stale · age" tag; superseded ones are struck through and folded behind "Show n superseded facts"), Decision history beside Lessons, Luca's notes (amber-tinted, signed, composer with Send to sign) beside Versions. Confidence and conviction are a number plus a 4 px track in the author's colour. On a phone the order is decision first (Proposal, Thesis, Analysis, Notes, Decisions, Lessons, Versions) under a sticky section index that marks the current section.

### Signature on the dossier
As on the chart: hovering an author's avatar, or a name in the Signatures legend, lights every fact they signed across the mosaic and dims the rest to 30%; clicking a legend name pins it.

### Honest sources
Data the Runtime does not expose yet is either rebuilt from real reads (with a quiet info note that says how) or shown as unavailable with the endpoint it waits for. Never sample data. Dev fixtures (`COCKPIT_*_FIXTURES=1`, dev server only) put a warn **Sample data** tag in the page header, so a synthetic figure is never mistaken for the account.

### Threshold tick (Portfolio signature)
Every exposure figure is drawn against its limit. A sunken track (black at 30%, 4 px tall, 4 px radius), a fill in `fg-muted` that turns warn at 80% of the limit and down past it, and a 2 px `fg` tick where the Risk Gate draws the line. For minimums (cash reserve, R:R) the tick marks the floor and warn starts below 1.25× of it. The same bar serves allocation rows, the limits table and the edit review, where the tick moves to the new value over current usage. Growth is `.bar-grow` (scaleX from the left, 520 ms, settle curve).

### Status word
`Within` (check, `fg-subtle`), `Near` (warn on its soft tint), `Over` (down on its soft tint). Always an icon and a word, never colour alone. Warn means near, down means breached; up and down stay reserved for P&L.

### Summary band (Portfolio)
One tile. Equity is the page's only large figure (30 px semibold, tabular, -0.025em; 22 px on the phone) with the day change as a tag on its up/down tint. Then six meters, each tied to what it is measured against: Unrealized P&L, Realized today, Invested (% of equity), Cash (% and minimum reserve), Positions (n / max), Open risk (loss if every stop fills, % of equity). The phone keeps four.

### Equity curve
lightweight-charts, Legend styling: no grid, area in $ coloured up or down by the period's return, periods as a segmented control (1D 1W 1M 3M YTD 1Y All). The SPY toggle (`aria-pressed`) switches to two lines indexed to 0% at the period start with a dotted zero line, never a second axis. Drawdown sits in its own pane under the curve (down area, stretch 0.34). A crosshair legend shows date, value, return and drawdown. Fewer than two points shows "History too short" instead of a line.

### Allocation
Horizontal rows by sector or position (segmented control), each a threshold-tick bar with value, weight and the limit in the header ("threshold 30%"). Cash closes the list against its reserve floor. Near or breached rows raise a one-line note at the top. No pie.

### Capital dialogs
Close or reduce, and stop/target edits, run a debounced dry run as the user types and show the Runtime's preview (quantity, price, value, realized PnL or new risk and R:R) and the Risk Gate's answer before the primary unlocks. A refusal shows the Gate's reasons verbatim in the dialog. Editing limits takes two steps: values (fractions typed as %, bounds checked) plus a required reason, then **Review** shows before → after on the threshold tick with the status change, then **Confirm & apply**. History lists version, author, reason and each change. While the Runtime is unreachable or Halt is active every capital action is disabled and says why.

### Settings ledger (Settings)
`/settings` is an index tile (232 px, sticky) beside the section column (max 1120 px). The index lists five sections with one line of state each (warn near, down for refusal or breach, `fg-subtle` otherwise) and an accent count of draft edits, then **Elsewhere**: two-line links to what is configured on other pages (Risk limits in Portfolio, opened on its tab via `?tab=risk`; News sources; Watchlist; Costs & tokens). On a phone the index is the page and each section is its own page with a back link. Each setting is a ledger row: label and description on the left, the control in a 17.5 rem column on the right (segmented control for bool and up to three short options, select for longer enums, time field, number with unit), and under it "now X → Y" when drafted, Modified or Default, the range written once ("7–3650 days"). Tags: **On restart**, **Pending restart** (warn), **Capital** (a shield: the change needs an explicit confirmation).

### Draft bar and review sheet
Edits stay in a draft until reviewed: a raised bar sticks to the bottom of the section column (above the bottom nav on a phone) with "N changes · Review", Discard and the count of values to fix. **Review** opens a sheet (right, 520 px; bottom on a phone) that runs the Runtime's dry run and lists each change as accepted or refused, with refusals and warnings verbatim; a required reason (it stays in the history); a checkbox for capital settings; then the one primary **Confirm & apply**. Settings that apply on restart raise a warn banner afterwards. The history lists version, author, reason and changes, filtered to the section, with Restore (a dialog showing the diff back to that version).

### Prompt editor
Inside the agent's detail: a mono textarea with characters, lines and +/- counts; **Review the differences** shows the diff, side by side from 1180 px or unified (toggle), unchanged runs folded, with the reason and **Confirm version N+1**. The note says it applies from the next cycle. On a phone the editor opens full screen. Versions list author, reason and age with Restore.

### Write-only keys
Keys are never read back: a row shows the source (Store, Environment, Missing), `•••• last4`, the last update and the last connection test. The field is a password input that is never prefilled, never in React state or the query cache, and is emptied before the request resolves. Broker keys require a confirmation checkbox; keys from the environment cannot be removed from the cockpit. Each provider has **Test connection**.

### Runtime health
Meters (uptime, SSE clients, database, failing jobs, broker, LLM) with a "Live" dot in `fg-muted` (warn when stale), then jobs and recent errors. Database size is drawn on the threshold tick against the alert setting; the agents' daily budgets use the same bar.

### News layout
`/news` is the agents' own news archive, open to Luca. On the desk: a page header (News, "The same archive the agents read", the Sample data tag in dev, a freshness line "Live · Last news X ago", and a ghost **Sources** trigger with a warn count of failing sources), then the **Feed** tile (search, scope segmented All / Portfolio / Watchlist, filter menus Ticker, Theme, Source, Provider, each active one removable in place, Reset) and the **Reader** tile behind a gutter (420–860 px, default 580, remembered) with tabs News | Calendar; the Calendar tab counts portfolio and watchlist events in the next 48 h. The reader always shows something: the newest item until Luca picks one. On the phone: Feed / Calendar tabs, search plus a **Filters** bottom sheet with chip groups, and the reader as a pushed page with a back control. `?ticker=SYM` opens the wire filtered; the ticker page header and the Terminal chart header link there (newspaper icon).

### Wire row
Time in tabular `fg-subtle`, headline in body weight (two lines max), then source · provider, ticker tags (holdings in `fg`, others muted) and the usage marks. Day headers stick (Today, Yesterday, weekday and date). ↑/↓ and j/k move the selection. The list pages on scroll; newer items never push what Luca is reading: they wait behind a floating **N new news** button that reveals them at the top.

### Usage mark
Who used an item, as counts: book (reads), quote (citations), forward (forwards) icons with a number, drawn only when non-zero; forwards take Luca's author colour because only Luca forwards. A live `news.used` event updates the counts in place.

### Usage trace
In the reader under the body: "Usage by agents" with a counts line (reads, citations, forwards, agents), then one row per use, newest first: author avatar, "X read / cited / forwarded it to Y", age, and a link line to where it happened ("Cycle N · chat #SYM" or "chat with Luca"). Forward rows carry Luca's note in quotes. Never used: "No agent has read it yet".

### Forward menu and news attachment
**Forward** is the reader's one primary. It opens a popover: Ticker agents first (a ticker without its agent reads "SYM · to the PM" and goes to the Portfolio Manager), then Office. Choosing opens that agent's chat in Office with the item attached to the composer: a chip with headline, source and time, and an X to drop it. The note is the message and is required; Send sends `forward_news`. A refusal shows verbatim above the composer; a Runtime without the command says so and names `POST /v1/commands/forward_news`.

### Body honesty
Full text when the source gives it, otherwise the summary with "The source provides only the summary", or only the headline with "The source provides only the headline"; always a ghost "Open on host" link (http and https only).

### Calendar row
Macro and earnings for the next 7 days, kind segmented All / Macro / Earnings, grouped by day. A row: time, three 3×10 px importance bars (filled `fg-muted`, empty `hover`), event and country or ticker, and Actual / Expected / Previous figures that wrap under the name on narrow tiles (container query). Events on holdings or the watchlist are lifted to `fg` with a briefcase or eye icon that has a title; past events recede.

### Sources sheet
A right sheet (bottom on the phone): one row per source with name, provider, a status word (Active, Error with the error verbatim in warn, Disabled, Not available), last fetch age and item count; a Switch (item radius, never a pill), Refresh, and a two-step Remove for RSS. **Refresh all** in the header. An add form for RSS/Atom (name + http(s) URL, checked before sending). Every command answers inline on its row.

### Collapsed rail
What a hidden tile leaves behind: a 32 px strip on the desk, ground-coloured with the tile radius, holding the tile's icon and its name set vertically (horizontal for the bottom panel), and a count tag when the hidden tile has something waiting (orders to approve). The whole strip is the reopen button; its tooltip shows the shortcut. It is the only control in the strip.

### Briefing (Assistant masthead)
"What happened since HH:MM": the Bridge's summary in 15 px body text (no summary when the Bridge's budget is spent or nothing happened), the portfolio change as value plus a tag on its up/down tint, the counts as one line (zeros left out, numbers in warn when they wait for Luca), then up to six items newest first, each a time, a title and a one-line detail with a severity dot: critical in `halt`, attention in warn, info as a hollow ring. Hover or focus reveals **Ask the Bridge** on an item (always shown under a coarse pointer), which sends the item to the Bridge with its reference as context. **Mark as read** (ghost) moves the "since" mark. Quiet state: one line "Nothing new since …" with the portfolio change. Compact form: one 32 px row (severity dot of the worst item, Briefing, since, the summary truncated) that opens in place (`.expand`, scrolls inside after half the viewport).

### Bridge thread
The conversation and composer pattern, with the Bridge as an author: mint avatar (BR), name Bridge. Luca's messages sent from another page carry "from Terminal · AAPL" under them. An agent's answer relayed by the Bridge is signed by that agent with "response forwarded by Bridge" beside the name. References are quiet 20 px tags with an icon (ticker, position, order, proposal, agent, cycle) that link to the page that holds them. An error from the Bridge (budget spent, a failed turn) is a warn-soft block with a warn icon and the reason verbatim. While a turn runs, a line at the bottom shows a mint breathing dot and "The Bridge is thinking…" or "The Bridge uses `tool`" in mono; the composer's Send becomes a Stop button while the field is empty. A message being sent shows "Sending…"; a refused one keeps the text with the Runtime's reason, **Retry** and **Discard**.

### Action card
A capital action the Bridge proposes, never executed without Luca. `raised` surface, control radius, inside the Bridge's message: the command in words as title ("Reduce AAPL by 20 shares"), the Bridge's one-line summary, then the payload as a label/value list beside the Runtime's preview (a sunken box: "Runtime preview · Risk Gate: passes / it would refuse", the Gate's reasons verbatim, the preview figures). A status tag on the right: Pending confirmation (warn), Executing, Executed (up), Rejected (down), Cancelled (neutral). Pending cards end with the one primary, labelled with the action (Confirm reduction, Confirm closure), a ghost Cancel, and a line saying the Runtime rechecks Halt, Risk Gate and the current state. Confirm is disabled, with the reason inline and in its tooltip, while the Runtime is unreachable, while Halt is active for order commands, or when the preview says the Gate would refuse. Decided cards show the result in place: who decided and when, and the Runtime's reasons verbatim (an executed order's broker line, or the Gate's refusal on the down tint). It sends `bridge_action_decide` with `confirm: true`; nothing else in the UI can run it.

### Conversation list (Assistant)
New conversation and the tile's hide button in the header, a search field (titles and messages), then two-line rows: title and time, then the last line with its author's short name; a mint breathing dot while a turn runs, a warn "n to confirm" tag when actions wait. A row's menu renames in place or archives. **Archived** at the foot switches the list to archived conversations (Return to conversations).

### Live status
The right tile of the Assistant, sections separated by spacing: **Portfolio** (equity with the day change tag, unrealized P&L, cash with its share, positions; Open), **Bridge actions to confirm** (each opens its conversation), **Office** (working agents with what they are doing, how many wait, then the PM's queue), **System** (the Halt line or Trading active, Runtime freshness, account, broker stream). Every section says "Runtime unreachable" or names the missing endpoint instead of a skeleton that never resolves.

### Mini Bridge
The shell's Bridge tile on every page but the Assistant: the same conversations, smaller. Header: Bridge avatar, the current conversation's title as a menu (New conversation, the eight most recent with live dot and pending count), Open in Assistant, close. The composer shows the page's context as a removable tag ("Context Terminal · AAPL"): the open ticker, the selected position on Portfolio, the agent on its Office view; it travels with every message until Luca removes it. While the Runtime does not expose the Bridge, the tile says which endpoint is missing and falls back to writing an agent directly with `@agent`.

## Do's and Don'ts

### Do:
- **Do** sign every mark: drawings, watchlist rows, orders and messages show their author avatar.
- **Do** show freshness and the account at all times, and say how old stale data is.
- **Do** keep primary azure for the one committing action in view.
- **Do** disable commands while the Runtime is unreachable or Halt is active, and say why.
- **Do** let every tile around the chart hide and resize, and remember the layout.
- **Do** let the Runtime be the source of truth: show its refusal reasons verbatim inside the dialog that caused them.

### Don't:
- **Don't** draw borders around tiles or hairlines between regions: the desk gap separates them.
- **Don't** use a radius outside the four tokens, or a pill for anything but avatars and dots.
- **Don't** use gradients, glass or decorative shadows.
- **Don't** use green or red for anything but direction, side and P&L.
- **Don't** use `fg-faint` for readable text.
- **Don't** show sample or invented figures in production: every number comes from the Runtime.
