/** The Settings page: its list of sections and the open one. */
import { Link, useParams } from "react-router-dom"
import { ActivityIcon, BellIcon, ChevronLeftIcon, ChevronRightIcon, Clock3Icon, DatabaseIcon, ListChecksIcon, NewspaperIcon, ShieldCheckIcon, SirenIcon, SlidersHorizontalIcon, UsersRoundIcon, WalletCardsIcon, WalletIcon, type LucideIcon } from "lucide-react"
import { Badge } from "@/ds/ui/badge"
import { Button } from "@/ds/ui/button"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/ds/ui/empty"
import { useIsMobile } from "@/ds/hooks/use-mobile"
import { useCrumbs } from "@/app/shell/page-meta"
import { PageAlerts } from "@/app/shell/page-alerts"
import { PATH, settingsPath } from "@/app/routes"
import { MissingReads, type ReadState } from "@/app/data/not-loaded"
import AccountsSection from "@/app/settings/accounts"
import { AgentsSection } from "@/app/settings/agents"
import { AlertsSection } from "@/app/settings/alerts"
import { DataSection } from "@/app/settings/data"
import { DraftProvider, PendingRestart, useDraft } from "@/app/settings/draft"
import { HealthSection } from "@/app/settings/health"
import { DraftBar, ReviewDialog } from "@/app/settings/review"
import { RiskGateSection } from "@/app/settings/risk"
import { SectionSettings } from "@/app/settings/setting-row"
import type { SettingItem } from "@/features/settings/values"
import { useRead } from "@/lib/runtime/hooks"
import { cn } from "cn"

type Section = { id: string; label: string; icon: LucideIcon; summary: string }
const SECTIONS: Section[] = [
  { id: "agents", label: "Agents", icon: UsersRoundIcon, summary: "Model, endpoint, effort, budget and prompt of each agent" },
  { id: "accounts", label: "Accounts", icon: WalletIcon, summary: "Broker accounts and who approves orders" },
  { id: "market", label: "Market and schedules", icon: Clock3Icon, summary: "Session hours, timeframe and cycle cadence" },
  { id: "alerts", label: "Alert rules", icon: SirenIcon, summary: "Price, news and risk rules" },
  { id: "risk", label: "Risk gate", icon: ShieldCheckIcon, summary: "Turn each risk gate rule on or off and set its thresholds, per account" },
  { id: "notifications", label: "Notifications", icon: BellIcon, summary: "Where each severity reaches you, quiet hours" },
  { id: "data", label: "Data and storage", icon: DatabaseIcon, summary: "Retention, database size and backups" },
  { id: "health", label: "Runtime health", icon: ActivityIcon, summary: "Version, jobs, recent errors, connections" },
]
const ELSEWHERE: { label: string; page: string; to: string; icon: LucideIcon }[] = [
  { label: "Risk limits", page: "Portfolio", to: `${PATH.settings}/risk`, icon: ShieldCheckIcon },
  { label: "News sources", page: "News", to: `${PATH.news}?tab=sources`, icon: NewspaperIcon },
  { label: "Watchlist", page: "Markets", to: PATH.markets, icon: ListChecksIcon },
  { label: "Costs", page: "Agents", to: `${PATH.agents}?tab=costs`, icon: WalletCardsIcon },
]
/** The pages of the list, plus one for each section of the program that none of them shows. */
function useSections(): Section[] {
  const { settings } = useDraft()
  const unknown = (settings?.sections ?? []).filter((s) => !SECTIONS.some((known) => known.id === s.id))
  return [...SECTIONS, ...unknown.map((s) => ({ id: s.id, label: s.title, icon: SlidersHorizontalIcon, summary: "Other settings" }))]
}

/** The page of the list a setting is edited on. */
const sectionOfItem = (item: SettingItem, sectionId: string) => (item.key === "approval_mode" ? "accounts" : sectionId)

/** Settings (DECISIONS §19): one draft across sections, applied with a reason; what has a page of its own is linked, not repeated. */
export function SettingsPage() {
  const q = useRead("settings", {}, { every: 120 })
  return (
    <DraftProvider settings={q.data ?? null}>
      <SettingsLayout query={q} />
    </DraftProvider>
  )
}

/** The title, the list of sections and the open one. */
function SettingsLayout({ query }: { query: ReadState }) {
  const raw = useParams().section
  const sections = useSections()
  const section = sections.find((s) => s.id === raw)
  const mobile = useIsMobile()
  useCrumbs(section ? [{ label: "Settings", to: PATH.settings }, { label: section.label }] : [{ label: "Settings" }])
  const current = section?.id ?? (mobile ? null : "agents")
  return (
    <div className="flex min-h-full flex-col gap-6 p-4 md:p-6">
      <PageAlerts />
      {(!mobile || !current) && (
        <div className="flex flex-col gap-1">
          <h1 className="text-2xl font-semibold tracking-tight">Settings</h1>
          <p className="text-sm text-muted-foreground">How the fund runs. Every change is checked by the program and kept with your reason.</p>
        </div>
      )}
      <MissingReads reads={{ settings: query }} />
      <PendingRestart />
      {mobile ? (
        current ? (
          <div className="flex flex-col gap-4">
            <Button variant="ghost" size="sm" className="self-start" nativeButton={false} render={<Link to={PATH.settings} />}><ChevronLeftIcon />Settings</Button>
            <h1 className="text-2xl font-semibold tracking-tight">{section?.label}</h1>
            <SectionBody id={current} />
          </div>
        ) : <SectionNav current={null} list />
      ) : (
        <div className="grid items-start gap-8 md:grid-cols-[14rem_minmax(0,1fr)]">
          <SectionNav current={current} />
          <div className="flex min-w-0 flex-col gap-6"><SectionBody id={current!} /></div>
        </div>
      )}
      <div className="flex-1" />
      <DraftBar />
      <ReviewDialog />
    </div>
  )
}

/** The list of sections, with the number of changes of each and a dot when something is wrong. */
function SectionNav({ current, list }: { current: string | null; list?: boolean }) {
  const { changes, invalid, settings } = useDraft()
  const sections = useSections()
  const health = useRead("runtime_health", {}, { every: 30 }).data
  const counts: Record<string, number> = {}
  for (const { item } of [...changes, ...invalid]) {
    const found = settings?.sections.find((s) => s.items.some((i) => i.key === item.key))
    if (!found) continue
    const id = sectionOfItem(item, found.id)
    counts[id] = (counts[id] ?? 0) + 1
  }
  const unhealthy = !!health && (health.broker.ok === false || health.llm.ok === false || health.jobs.some((j) => j.last_status === "error"))
  return (
    <nav aria-label="Settings sections" className={cn("flex flex-col gap-1", !list && "sticky top-0")}>
      {sections.map((s) => (
        <Link key={s.id} to={settingsPath(s.id)} aria-current={s.id === current ? "page" : undefined} className={cn("flex items-center gap-3 rounded-lg px-3 text-sm hover:bg-muted", list ? "rounded-none border-b px-1 py-3.5 last:border-b-0" : "py-2", s.id === current && "bg-muted font-medium")}>
          <s.icon className="size-4 shrink-0 text-muted-foreground" />
          <span className="flex min-w-0 flex-1 flex-col"><span>{s.label}</span>{list && <span className="text-xs text-muted-foreground">{s.summary}</span>}</span>
          {counts[s.id] ? <Badge variant="secondary">{counts[s.id]}</Badge> : null}
          {s.id === "health" && unhealthy && <span className="size-2 rounded-full bg-warning" aria-label="Something needs attention" />}
          {list && <ChevronRightIcon className="size-4 text-muted-foreground" />}
        </Link>
      ))}
      <span className="mt-4 px-3 pb-1 text-xs font-medium text-muted-foreground">Lives on its page</span>
      {ELSEWHERE.map((e) => (
        <Link key={e.label} to={e.to} className="flex items-center gap-3 rounded-lg px-3 py-2 text-sm text-muted-foreground hover:bg-muted hover:text-foreground">
          <e.icon className="size-4 shrink-0" /><span className="flex-1">{e.label}</span><span className="text-xs">{e.page}</span>
        </Link>
      ))}
    </nav>
  )
}

/** What the chosen section shows; a section the page does not know lists its settings. */
function SectionBody({ id }: { id: string }) {
  if (id === "agents") return <AgentsSection />
  if (id === "accounts") return <AccountsSection />
  if (id === "data") return <DataSection />
  if (id === "health") return <HealthSection />
  if (id === "risk") return <RiskGateSection />
  if (id === "alerts") return <AlertsSection />
  if (id === "notifications") {
    return <Empty className="border py-10"><EmptyHeader><EmptyTitle>Notification settings are not available yet</EmptyTitle><EmptyDescription>Which severity reaches you where, and quiet hours, cannot be set yet.</EmptyDescription></EmptyHeader></Empty>
  }
  return <SectionSettings section={id} />
}
