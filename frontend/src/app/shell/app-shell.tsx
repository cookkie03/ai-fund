import { useRef, useState, type ReactNode } from "react"
import { Link, useLocation } from "react-router-dom"
import { useTheme } from "next-themes"
import { SidebarInset, SidebarProvider } from "@/ds/ui/sidebar"
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/ds/ui/sheet"
import { Button } from "@/ds/ui/button"
import { AppSidebar, MobileTabBar, MobileTopBar, NAV, TopBar, type Freshness, type Section, type ThemeChoice } from "@/ds/blocks/shell"
import { useIsMobile } from "@/ds/hooks/use-mobile"
import { useRuntime, useNow, STALE_AFTER_MS } from "@/lib/runtime/provider"
import { useCommand } from "@/lib/runtime/hooks"
import { useNeedsYou } from "@/app/data/needs-you"
import { useBridge } from "@/features/bridge/state"
import { marketSession } from "@/lib/market"
import { fmtAge, fmtWhen } from "@/lib/format"
import { PATH, SECTION_LABEL, sectionOf } from "@/app/routes"
import { useUi } from "@/app/ui-state"
import { usePageMeta } from "./page-meta"
import { DemoBadge } from "./demo-badge"
import { Notifications } from "./notifications"
import { SearchDialog } from "./search"
import { AssistantView } from "@/app/assistant/assistant-view"
import { turnOfConversation } from "@/app/assistant/turn"
import { Alert, AlertDescription, AlertTitle } from "@/ds/ui/alert"

const linkFor = (s: Section) => <Link to={PATH[s]} />

/** Slim warning banner shown in the app shell while the LLM provider is down. */
function LlmUnavailableBanner() {
  const { health } = useRuntime()
  if (!health || health.llm_available) return null
  const since = health.llm_unavailable_since ? fmtWhen(health.llm_unavailable_since) : "—"
  const nextRetry = health.llm_next_retry_at ? fmtWhen(health.llm_next_retry_at) : "—"
  const queued = health.llm_queued_tasks ?? 0
  const kind = health.llm_reason || "unavailable"
  return (
    <Alert variant="destructive" className="m-4 text-sm">
      <AlertTitle>AI provider unavailable</AlertTitle>
      <AlertDescription>
        AI provider unavailable since {since} ({kind}). Next retry at {nextRetry}. {queued} task{queued === 1 ? "" : "s"} queued.
      </AlertDescription>
    </Alert>
  )
}

function useFreshness(): Freshness {
  const { connection } = useRuntime()
  const now = useNow(5000)
  if (connection.booting) return { state: "connecting" }
  if (!connection.reachable) return { state: "unreachable" }
  if (connection.lastSyncAt && now - connection.lastSyncAt > STALE_AFTER_MS) return { state: "stale", age: fmtAge(connection.lastSyncAt, now) }
  return { state: "live" }
}

function useDecisionsCount() {
  const needs = useNeedsYou()
  return needs.items.filter((i) => i.group !== "alerts").length
}

function useHalt() {
  const { health, connection } = useRuntime()
  const halt = useCommand("halt", { success: "Trading halted: no order reaches the broker", invalidate: [["health"], ["orders"]] })
  const resume = useCommand("resume", { success: "Trading resumed", invalidate: [["health"]] })
  return {
    halted: !!health?.halted,
    disabled: !connection.reachable || halt.isPending || resume.isPending,
    onHalt: () => halt.mutate({ cancel_open: true, confirm: true }),
    onResume: () => resume.mutate({ confirm: true }),
  }
}

/** The app frame (DECISIONS §2): sidebar and top bar stay fixed, only the page scrolls; the Assistant panel sits on the right. */
export function AppShell({ children, onLogout }: { children: ReactNode; onLogout?: () => void }) {
  const { pathname } = useLocation()
  const mobile = useIsMobile()
  const section = sectionOf(pathname)
  const { crumbs } = usePageMeta()
  const { health } = useRuntime()
  const { theme, setTheme } = useTheme()
  const ui = useUi()
  const bridge = useBridge()
  const freshness = useFreshness()
  const decisions = useDecisionsCount()
  const halt = useHalt()
  const now = useNow(15_000)
  const m = marketSession(now)
  const [search, setSearch] = useState(false)
  const [more, setMore] = useState(false)
  const onAssistantPage = section === "assistant"
  const busy = Object.keys(bridge.live).some((id) => !!turnOfConversation(Number(id), bridge.live, undefined))
  const crumbList = (crumbs ?? [{ label: SECTION_LABEL[section] }]).map((c) => ({ label: c.label, link: c.to ? <Link to={c.to} /> : undefined }))
  const account = health?.account_label || "Account"

  if (mobile) {
    return (
      <div className="flex h-dvh flex-col bg-background text-foreground">
        <MobileTopBar title={crumbs?.at(-1)?.label ?? SECTION_LABEL[section]} freshness={freshness} notifications={<Notifications size="icon" />} {...halt} haltDisabled={halt.disabled} onSearch={() => setSearch(true)} onAssistant={() => ui.setAssistantOpen(true)} />
        <LlmUnavailableBanner />
        <main className="min-h-0 flex-1 overflow-y-auto">{children}</main>
        <MobileTabBar active={NAV.slice(0, 4).some((n) => n.id === section) ? section : "more"} decisions={decisions} renderLink={linkFor} onMore={() => setMore(true)} />
        <Sheet open={ui.assistantOpen && !onAssistantPage} onOpenChange={ui.setAssistantOpen}>
          <SheetContent side="bottom" showCloseButton={false} className="h-[94dvh] gap-0 rounded-t-2xl p-0">
            <SheetHeader className="sr-only"><SheetTitle>Assistant</SheetTitle></SheetHeader>
            <AssistantView variant="sheet" onClose={() => ui.setAssistantOpen(false)} />
          </SheetContent>
        </Sheet>
        <Sheet open={more} onOpenChange={setMore}>
          <SheetContent side="bottom" className="rounded-t-2xl">
            <SheetHeader><SheetTitle>More</SheetTitle></SheetHeader>
            <div className="flex flex-col gap-1 px-4 pb-6">
              {[...NAV.slice(4), { id: "settings" as Section, label: "Settings" }].map((n) => (
                <Button key={n.id} variant="ghost" className="justify-start" nativeButton={false} render={<Link to={PATH[n.id]} onClick={() => setMore(false)} />}>{n.label}</Button>
              ))}
            </div>
          </SheetContent>
        </Sheet>
        <SearchDialog open={search} onOpenChange={setSearch} />
        <DemoBadge />
      </div>
    )
  }

  const panelOpen = ui.assistantOpen && !onAssistantPage
  return (
    <SidebarProvider className="h-svh overflow-hidden">
      <AppSidebar active={section} decisions={decisions} account={account} theme={(theme as ThemeChoice) ?? "system"} onTheme={setTheme} onLogout={onLogout} renderLink={linkFor} />
      <SidebarInset className="min-w-0 overflow-hidden">
        <TopBar
          crumbs={crumbList}
          freshness={freshness}
          market={{ session: m.session, label: m.label, clock: m.clock, next: m.nextLabel }}
          notifications={<Notifications />}
          halted={halt.halted}
          haltDisabled={halt.disabled}
          onHalt={halt.onHalt}
          onResume={halt.onResume}
          onSearch={() => setSearch(true)}
          assistantOpen={panelOpen}
          assistantBusy={busy}
          onAssistant={ui.toggleAssistant}
          showAssistantToggle={!onAssistantPage}
          compact={panelOpen}
        />
        <LlmUnavailableBanner />
        <div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
      </SidebarInset>
      {panelOpen && <AssistantColumn />}
      <SearchDialog open={search} onOpenChange={setSearch} />
      <DemoBadge />
    </SidebarProvider>
  )
}

/** The right column: same 8 px edges as the inset, resizable 320–560 px by dragging its edge (A1, A2). */
function AssistantColumn() {
  const ui = useUi()
  const drag = useRef<{ x: number; w: number } | null>(null)
  const [resizing, setResizing] = useState(false)
  const onDown = (e: React.PointerEvent) => {
    drag.current = { x: e.clientX, w: ui.assistantWidth }
    setResizing(true)
    ;(e.target as HTMLElement).setPointerCapture(e.pointerId)
  }
  const onMove = (e: React.PointerEvent) => {
    if (!drag.current) return
    ui.setAssistantWidth(drag.current.w + (drag.current.x - e.clientX))
  }
  const onUp = () => {
    drag.current = null
    setResizing(false)
  }
  return (
    <div className="relative h-svh shrink-0 py-2 pr-2" style={{ width: ui.assistantWidth }}>
      <div role="separator" aria-orientation="vertical" aria-label="Resize the Assistant panel" title="Drag to resize · 320–560 px" onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} className="absolute inset-y-2 -left-1 z-10 flex w-2 cursor-col-resize items-center justify-center">
        <span className={resizing ? "h-8 w-0.5 rounded bg-foreground" : "h-8 w-0.5 rounded bg-border"} />
      </div>
      <div className="h-full overflow-hidden">
        <AssistantView variant="panel" onClose={() => ui.setAssistantOpen(false)} />
      </div>
    </div>
  )
}
