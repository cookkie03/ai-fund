# HANDOFF: Full Frontend Modernization with shadcn-ui + Base UI

> **Document Type:** Agent Handoff & Goal Definition  
> **Workspace:** `/home/luca/ai-fund/shadcn-ui-migration`  
> **Target Branch:** `shadcn-ui-migration`  
> **Reference Specs:** Official shadcn Base UI (`https://ui.shadcn.com/docs/components/base`)  
> **Created:** 2026-11-24  

---

## 1. Goal Definition (Primary Directive)

Perform a **complete frontend modernization and migration** (`frontend/`) adopting the official standard **shadcn-ui with Base UI (`@base-ui/react`)**.

> **Key user directive:**
> **Do not bind strictly to current legacy UI or components.**
> Use **exclusively** what is part of the official [ui.shadcn.com](https://ui.shadcn.com/) catalog (in particular the pages [`/docs/components/base`](https://ui.shadcn.com/docs/components/base), blocks, charts, design systems, elements, theming and Lucide icons).
> Redesign and refactor views adopting modern shadcn blocks and components instead of limiting to a 1:1 wrapper replacement of old code.

### Hard Constraints:
1. **Only shadcn Base UI (`@base-ui/react`)**: No Radix UI primitives. At the end of the migration `radix-ui` and `@radix-ui/*` must be completely uninstalled and absent (`0` residual imports).
2. **Catalog-first**: Everything added must come directly from the official shadcn ecosystem (base components, layout blocks, sidebar, card, tables, alert, badge, tabs, chart wrappers, theming).
3. **Theming & Design System**: Keep the dark desk/trading-cockpit palette (OKLCH from `DESIGN.md`: desk, ground, raised, market and agent accents) by grafting it onto CSS variables and standard shadcn tokens (Tailwind v4).
4. **Zero Broken States**: At every logical commit, the frontend must compile without errors:
   ```bash
   npm run typecheck && npm run build
   ```
5. **Core Functionality Preservation**: Application logic, API/SSE calls, the bridge with the backend runtime, portfolio/orders/dossier data and the Lightweight Charts graph must remain perfectly operational within the modern interface.

---

## 2. Skills and Tools Available

All necessary skills are already configured on the branch (`.agents/skills/` and `.claude/skills/`):

- **`/shadcn`**: To query shadcn documentation, components, blocks, registry and official snippets.
- **`/migrate-radix-to-base`**: Guide to exact primitive and prop mapping from Radix to `@base-ui/react` (e.g. `render` prop instead of `asChild`, portals, positioner and popup).
- **`/impeccable`**: For visual audit, interface hierarchy, block consistency and design system refinement.
- **`/taste-skill`**: To elevate aesthetic quality and component balance.
- **`/ask-matt`**: For React/TypeScript architectural clarifications or clean refactoring.
- **`/lightweight-charts`**: To harmonize financial chart canvases within new shadcn Card and Tile.

---

## 3. Redesign Scope (Components & Blocks)

Do not be bound to preexisting code; leverage shadcn official components and blocks for Base UI:

### A. Primitives & Elements (`/docs/components/base/*`)
- **Action & Controls**: Button, Toggle, Toggle Group.
- **Forms & Inputs**: Input, Textarea, Select, Switch, Checkbox, Slider, Label.
- **Overlays & Dialogs**: Dialog, Sheet (Drawer), Popover, Tooltip, Alert Dialog, Hover Card.
- **Navigation & Menus**: Dropdown Menu, Menubar, Context Menu, Tabs, Breadcrumb.
- **Feedback & Display**: Badge, Avatar, Skeleton, Separator, Scroll Area, Sonner (Toast), Accordion, Card.

### B. Shell & Layout Blocks
- Rethink `AppShell`, side/top navigation and split views using **shadcn Blocks** patterns (Sidebar, Header, Metric Cards, Collapsible Panels).
- **Terminal / Cockpit**: Organize sections into clean Cards and Panels with header, statistics, status badge and toggle group.
- **Office / Dossier**: Structure the decision feed and agent proposals with standard shadcn Card and Dialog.
- **Portfolio & Orders**: Use tables and dock panels with semantic badges (Long/Short, PnL, Status).

---

## 4. Phased Execution Plan

### Phase 1: Base UI Initialization & Shadcn Setup
1. Install `@base-ui/react` in `frontend/`:
   ```bash
   cd frontend && npm i @base-ui/react
   ```
2. Update `components.json` if needed to point to base style and verify Tailwind v4.
3. Configure theme tokens in `src/index.css` per shadcn / Tailwind v4 scheme.

### Phase 2: shadcn Base UI Components
- Install/generate official components from shadcn Base UI (Button, Input, Dialog, Tooltip, Tabs, Separator, Badge, Card, etc.).
- Use `/shadcn` and `/migrate-radix-to-base` to verify each component follows `@base-ui/react` architecture.
- Verify build: `npm run typecheck && npm run build`.

### Phase 3: Page & Block Redesign (Modern Layout)
- Replace old custom implementations with official shadcn blocks and patterns:
  - `src/shell/`: New shell with Sidebar/Header and collapsible panels.
  - `src/pages/terminal/`: Modular dashboard with shadcn Cards and clean metrics.
  - `src/features/dossier/`: Proposals and decisions redesigned with Base UI components.
  - `src/features/chart/`: Chart container integrated with shadcn controls and toolbars.
  - `src/features/portfolio/`: Clean data display with shadcn tables and badges.

### Phase 4: Radix UI Cleanup & Closure
1. Remove `radix-ui` from `package.json`:
   ```bash
   npm uninstall radix-ui
   ```
2. Verify total absence of residual references:
   ```bash
   grep -rn "radix-ui" src/
   ```
3. Final audit with `/impeccable` to validate aesthetics and consistency.
4. Full test and build:
   ```bash
   npm run typecheck && npm run build
   ```

---

## 5. How to Start the New Chat

In the terminal, open a new chat within the branch:

```bash
cd /home/luca/ai-fund/shadcn-ui-migration
claude
```

And assign the goal:

> **Read `@HANDOFF.md` and execute the total frontend migration/modernization using ONLY official shadcn-ui Base UI components and blocks (`https://ui.shadcn.com/docs/components/base`), eliminating every Radix UI residue and keeping `npm run typecheck` and `npm run build` green at every step.**
