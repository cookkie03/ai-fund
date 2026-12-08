import * as React from "react"
import { CheckIcon, ChevronDownIcon, HomeIcon, LineChartIcon, MonitorIcon, MoonIcon, MoreHorizontalIcon, NewspaperIcon, PanelRightIcon, PauseIcon, PlayIcon, SearchIcon, SettingsIcon, SparklesIcon, SunIcon, UsersIcon, WalletIcon } from "lucide-react"
import { Sidebar, SidebarContent, SidebarFooter, SidebarGroup, SidebarGroupLabel, SidebarHeader, SidebarMenu, SidebarMenuBadge, SidebarMenuButton, SidebarMenuItem, SidebarTrigger } from "@/ds/ui/sidebar"
import { Badge } from "@/ds/ui/badge"
import { Button } from "@/ds/ui/button"
import { Separator } from "@/ds/ui/separator"
import { Breadcrumb, BreadcrumbItem, BreadcrumbLink, BreadcrumbList, BreadcrumbPage, BreadcrumbSeparator } from "@/ds/ui/breadcrumb"
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger } from "@/ds/ui/alert-dialog"
import { Kbd } from "@/ds/ui/kbd"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/ds/ui/tooltip"
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/ds/ui/dropdown-menu"
import { AgentAvatar } from "@/ds/identity/agent-avatar"
import { AfMark } from "@/ds/identity/af-mark"
import { ToneBadge } from "@/ds/identity/status-badge"
import { LogOutIcon } from "lucide-react"
import { cn } from "cn"
import { useRuntime } from "@/lib/runtime/provider"
import { useAccounts, type Account } from "@/features/accounts/hooks"
import { useAuth } from "@/app/auth/auth-provider"

export type Section = "home" | "portfolio" | "decisions" | "agents" | "markets" | "news" | "assistant" | "settings"

export const NAV: { id: Section; label: string; icon: typeof HomeIcon }[] = [
  { id: "home", label: "Home", icon: HomeIcon },
  { id: "portfolio", label: "Portfolio", icon: WalletIcon },
  { id: "decisions", label: "Decisions", icon: CheckIcon },
  { id: "agents", label: "Agents", icon: UsersIcon },
  { id: "markets", label: "Markets", icon: LineChartIcon },
  { id: "news", label: "News", icon: NewspaperIcon },
  { id: "assistant", label: "Assistant", icon: SparklesIcon },
]

/** Renders the element a nav item becomes (a router link); the block never imports the router. */
export type LinkRenderer = (section: Section) => React.ReactElement

export type ThemeChoice = "light" | "dark" | "system"

/**
 * The app's navigation: shadcn Sidebar, inset variant, collapsible to icons.
 * `account` is the name the user gave the broker account: the software never knows paper from live (DECISIONS §8).
 */
export function AppSidebar({
  active = "home",
  decisions = 0,
  theme = "system",
  onTheme,
  onLogout,
  renderLink,
  ...props
}: React.ComponentProps<typeof Sidebar> & { active?: Section; decisions?: number; theme?: ThemeChoice; onTheme?: (t: ThemeChoice) => void; onLogout?: () => void; renderLink?: LinkRenderer }) {
  const { username, accountId } = useAuth()
  const { data: accounts = [] } = useAccounts()
  const account = accounts.find(a => a.id === accountId)?.name ?? "Account"

  return (
    <Sidebar variant="inset" collapsible="icon" {...props}>
      <SidebarHeader>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton size="lg" render={renderLink?.("home")}>
              <AfMark className="size-8" />
              <span className="flex min-w-0 flex-col leading-tight"><span className="font-semibold">AI Fund</span><span className="truncate text-xs text-muted-foreground">{account}</span>{username ? ` · ${username}` : ""}</span>
            </SidebarMenuButton>
          </SidebarMenuItem>
          <SidebarMenuItem>
            <AccountSwitcher />
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarHeader>
      <SidebarContent>
        <SidebarGroup>
          <SidebarGroupLabel>Fund</SidebarGroupLabel>
          <SidebarMenu>
            {NAV.map((n) => (
              <SidebarMenuItem key={n.id}>
                <SidebarMenuButton isActive={active === n.id} tooltip={n.label} render={renderLink?.(n.id)}><n.icon /><span>{n.label}</span></SidebarMenuButton>
                {n.id === "decisions" && decisions > 0 && <SidebarMenuBadge>{decisions}</SidebarMenuBadge>}
              </SidebarMenuItem>
            ))}
          </SidebarMenu>
        </SidebarGroup>
      </SidebarContent>
      <SidebarFooter>
        <SidebarMenu>
          <SidebarMenuItem><SidebarMenuButton isActive={active === "settings"} tooltip="Settings" render={renderLink?.("settings")}><SettingsIcon /><span>Settings</span></SidebarMenuButton></SidebarMenuItem>
          <SidebarMenuItem>
            <DropdownMenu>
              <DropdownMenuTrigger render={<SidebarMenuButton size="lg" />}>
                <AgentAvatar actor="user" showName description={username ?? "Owner"} />
              </DropdownMenuTrigger>
              <DropdownMenuContent side="right" align="end" className="w-52">
                <DropdownMenuGroup><DropdownMenuLabel>{username ?? "You"}</DropdownMenuLabel></DropdownMenuGroup>
                <DropdownMenuRadioGroup value={theme} onValueChange={(v) => onTheme?.(v as ThemeChoice)}>
                  <DropdownMenuRadioItem value="light"><SunIcon />Light</DropdownMenuRadioItem>
                  <DropdownMenuRadioItem value="dark"><MoonIcon />Dark</DropdownMenuRadioItem>
                  <DropdownMenuRadioItem value="system"><MonitorIcon />System</DropdownMenuRadioItem>
                </DropdownMenuRadioGroup>
                <DropdownMenuSeparator />
                <DropdownMenuItem render={renderLink?.("settings")}><SettingsIcon />Settings</DropdownMenuItem>
                {onLogout && (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem onClick={onLogout}><LogOutIcon />Sign out</DropdownMenuItem>
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarFooter>
    </Sidebar>
  )
}

export type Freshness = { state: "live" | "connecting" | "stale" | "unreachable"; age?: string }

export function freshnessLabel({ state, age }: Freshness) {
  return state === "live" ? "Live" : state === "connecting" ? "Connecting…" : state === "stale" ? `Stale data${age ? ` · ${age}` : ""}` : "Runtime unreachable"
}

function FreshDot({ state }: { state: Freshness["state"] }) {
  return <span className={cn("size-1.5 shrink-0 rounded-full", state === "live" && "bg-success", state === "connecting" && "bg-muted-foreground ds-breathe", state === "stale" && "bg-warning", state === "unreachable" && "bg-destructive")} />
}

/** Always-visible data freshness: dot + word (+ age). */
export function FreshnessBadge({ state, age, onClick }: Freshness & { onClick?: () => void }) {
  return (
    <Badge variant="outline" className="gap-1.5" render={onClick ? <button type="button" onClick={onClick} aria-label="System status" /> : undefined}>
      <FreshDot state={state} />
      {freshnessLabel({ state, age })}
    </Badge>
  )
}

/** Account switcher: lists every account from the backend, shows its status, and only lets you
 * select accounts that are running (non-running ones are listed but disabled for data views). */
function AccountSwitcher() {
  const { targets, target, selectTarget } = useRuntime()
  const { username } = useAuth()
  const q = useAccounts()
  const accounts = q.data ?? []
  const byId = new Map(accounts.map((a) => [a.id, a]))
  const current = byId.get(target.id)

  const STATUS: Record<Account["status"], { label: string; tone: Parameters<typeof ToneBadge>[0]["tone"] }> = {
    running: { label: "Running", tone: "success" },
    stopped: { label: "Stopped", tone: "muted" },
    needs_setup: { label: "Needs setup", tone: "warning" },
    error: { label: "Error", tone: "destructive" },
  }

  const statusText = (s: Account["status"] | undefined) => (s ? STATUS[s].label : "—")

  if (q.isPending) {
    return (
      <SidebarMenuButton size="lg" disabled className="justify-between w-full">
        <span className="flex min-w-0 flex-col leading-tight">
          <span className="font-semibold truncate">{current?.name ?? "Account"}</span>
        </span>
        <ChevronDownIcon className="size-4 shrink-0 text-muted-foreground" />
      </SidebarMenuButton>
    )
  }

  // One login owns one account: without a choice there is no dropdown.
  if (accounts.length <= 1) {
    const only = accounts[0] ?? current
    return (
      <SidebarMenuButton size="lg" className="w-full">
        <span className="flex min-w-0 flex-col leading-tight">
          <span className="font-semibold truncate">{only?.name ?? current?.name ?? "Account"}</span>
          <span className="text-xs text-muted-foreground truncate">
            {only ? STATUS[only.status].label : "—"}{username ? ` · ${username}` : ""}
          </span>
        </span>
      </SidebarMenuButton>
    )
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <SidebarMenuButton size="lg" className="justify-between w-full">
            <span className="flex min-w-0 flex-col leading-tight">
              <span className="font-semibold truncate">{current?.name ?? "Account"}</span>
              {current && <span className="text-xs text-muted-foreground truncate">{STATUS[current.status].label}{username ? ` · ${username}` : ""}</span>}
            </span>
            <ChevronDownIcon className="size-4 shrink-0" />
          </SidebarMenuButton>
        }
      />
      <DropdownMenuContent side="right" align="end" className="w-56">
        <DropdownMenuGroup>
          <DropdownMenuLabel>Account</DropdownMenuLabel>
          {targets.map((t) => {
            const acct = byId.get(t.id)
            const status = acct?.status
            const running = status === "running"
            const detail = acct?.status_detail ?? null
            return (
              <DropdownMenuItem
                key={t.id}
                disabled={!running}
                onSelect={() => running && selectTarget(t.id)}
                className={cn("gap-3", !running && "opacity-60")}
              >
                <span className="flex min-w-0 flex-col leading-tight">
                  <span className="font-medium truncate">{t.label}</span>
                  {status && (
                    <span className="text-xs text-muted-foreground truncate">
                      {STATUS[status].label}{detail ? ` · ${detail}` : ""}
                    </span>
                  )}
                </span>
                <Badge variant={running ? "secondary" : "outline"}>{statusText(status)}</Badge>
              </DropdownMenuItem>
            )
          })}
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export type MarketClock = { session: "pre" | "open" | "post" | "closed"; label: string; clock: string; next?: string }

/** Exchange session and New York time. */
export function MarketBadge({ market, compact }: { market: MarketClock; compact?: boolean }) {
  return (
    <Tooltip>
      <TooltipTrigger render={<Badge variant="outline" className="gap-1.5" />}>
        <span className={cn("size-1.5 rounded-full", market.session === "open" ? "bg-success" : market.session === "closed" ? "bg-muted-foreground" : "bg-warning")} />
        {compact ? market.label : `NYSE · ${market.label} · ${market.clock} ET`}
      </TooltipTrigger>
      {market.next && <TooltipContent>{market.next}</TooltipContent>}
    </Tooltip>
  )
}

/** Halt / Resume trading. Halt always asks first. */
export function HaltButton({ halted = false, disabled, onHalt, onResume, size = "sm" }: { halted?: boolean; disabled?: boolean; onHalt?: () => void; onResume?: () => void; size?: "sm" | "default" | "icon-sm" }) {
  const icon = size === "icon-sm"
  if (halted)
    return (
      <AlertDialog>
        <AlertDialogTrigger render={<Button size={size} variant="outline" disabled={disabled} aria-label="Resume trading" />}><PlayIcon />{!icon && "Resume trading"}</AlertDialogTrigger>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Resume trading?</AlertDialogTitle>
            <AlertDialogDescription>The risk gate accepts orders again. Agents go back to proposing and sending orders as each account's approval mode allows.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter><AlertDialogCancel>Cancel</AlertDialogCancel><AlertDialogAction onClick={onResume}>Resume trading</AlertDialogAction></AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    )
  return (
    <AlertDialog>
      <AlertDialogTrigger render={<Button size={size} variant="destructive" disabled={disabled} aria-label="Halt trading" />}><PauseIcon />{!icon && "Halt"}</AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Halt all trading?</AlertDialogTitle>
          <AlertDialogDescription>No new order reaches the broker until you resume. Agents keep analysing and writing.</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter><AlertDialogCancel>Cancel</AlertDialogCancel><AlertDialogAction variant="destructive" onClick={onHalt}>Halt trading</AlertDialogAction></AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

export type Crumb = { label: string; link?: React.ReactElement }

/**
 * The slim bar at the top of the inset: sidebar toggle, where you are, search, freshness, market clock,
 * notifications, Halt, and in the right corner the Assistant panel toggle (mirror of the sidebar toggle, DECISIONS §13).
 * `compact` shortens the labels when the page is narrower (Assistant panel open).
 */
export function TopBar({
  crumbs = [],
  freshness = { state: "live" },
  market,
  notifications,
  halted,
  haltDisabled,
  onHalt,
  onResume,
  onSearch,
  onSystem,
  assistantOpen,
  assistantBusy,
  onAssistant,
  showAssistantToggle = true,
  compact,
}: {
  crumbs?: Crumb[]
  freshness?: Freshness
  market?: MarketClock
  notifications?: React.ReactNode
  halted?: boolean
  haltDisabled?: boolean
  onHalt?: () => void
  onResume?: () => void
  onSearch?: () => void
  onSystem?: () => void
  assistantOpen?: boolean
  assistantBusy?: boolean
  onAssistant?: () => void
  showAssistantToggle?: boolean
  compact?: boolean
}) {
  return (
    <header className="relative z-10 flex h-14 shrink-0 items-center gap-2 border-b px-4">
      <SidebarTrigger className="-ml-1" />
      <Separator orientation="vertical" className="mr-1 data-vertical:h-4 data-vertical:self-center" />
      <Breadcrumb className="min-w-0">
        <BreadcrumbList className="flex-nowrap">
          {crumbs.map((c, i) => (
            <React.Fragment key={`${c.label}-${i}`}>
              {i > 0 && <BreadcrumbSeparator />}
              <BreadcrumbItem className="min-w-0">{i === crumbs.length - 1 ? <BreadcrumbPage className="truncate">{c.label}</BreadcrumbPage> : <BreadcrumbLink render={c.link}>{c.label}</BreadcrumbLink>}</BreadcrumbItem>
            </React.Fragment>
          ))}
        </BreadcrumbList>
      </Breadcrumb>
      <div className="ml-auto flex shrink-0 items-center gap-2">
        {compact ? (
          <Button variant="outline" size="icon-sm" aria-label="Search instruments" title="Search instruments · ⌘K" onClick={onSearch}><SearchIcon /></Button>
        ) : (
          <Button variant="outline" size="sm" className="w-56 justify-start font-normal text-muted-foreground" onClick={onSearch}><SearchIcon />Search instruments<Kbd className="ml-auto">⌘K</Kbd></Button>
        )}
        <FreshnessBadge {...freshness} onClick={onSystem} />
        {market && <MarketBadge market={market} compact={compact} />}
        {notifications}
        <HaltButton halted={halted} disabled={haltDisabled} onHalt={onHalt} onResume={onResume} />
        {showAssistantToggle && (
          <>
            <Separator orientation="vertical" className="ml-1 data-vertical:h-4 data-vertical:self-center" />
            <Button variant="ghost" size="icon-sm" className={cn("relative -mr-1", assistantOpen && "bg-muted")} aria-label="Toggle Assistant panel" aria-pressed={assistantOpen} title="Assistant panel · ⌘J" onClick={onAssistant}>
              <PanelRightIcon />
              {assistantBusy && !assistantOpen && <span aria-label="The Assistant is working" className="absolute top-1 right-1 size-1.5 rounded-full bg-success ring-2 ring-background ds-breathe" />}
            </Button>
          </>
        )}
      </div>
    </header>
  )
}

/** Phone top bar: brand, page title, freshness, search, Assistant, notifications, Halt. */
export function MobileTopBar({ title, freshness = { state: "live" }, notifications, halted, haltDisabled, onHalt, onResume, onSearch, onAssistant, onSystem }: { title: string; freshness?: Freshness; notifications?: React.ReactNode; halted?: boolean; haltDisabled?: boolean; onHalt?: () => void; onResume?: () => void; onSearch?: () => void; onAssistant?: () => void; onSystem?: () => void }) {
  return (
    <header className="flex h-14 shrink-0 items-center gap-2 border-b bg-background px-4">
      <AfMark className="size-7" />
      <span className="truncate text-base font-semibold">{title}</span>
      <button type="button" onClick={onSystem} aria-label="System and markets" className="ml-1"><Badge variant="outline" className="gap-1.5"><FreshDot state={freshness.state} />{freshness.state === "live" ? "Live" : freshness.state === "connecting" ? "…" : freshness.state === "stale" ? "Stale" : "Offline"}</Badge></button>
      <div className="ml-auto flex items-center gap-0.5">
        <Button variant="ghost" size="icon" aria-label="Search instruments" onClick={onSearch}><SearchIcon /></Button>
        <Button variant="ghost" size="icon" aria-label="Open Assistant" onClick={onAssistant}><SparklesIcon /></Button>
        {notifications}
        <HaltButton halted={halted} disabled={haltDisabled} onHalt={onHalt} onResume={onResume} size="icon-sm" />
      </div>
    </header>
  )
}

/** Phone navigation: five tabs fixed at the bottom; the rest lives under More. */
export function MobileTabBar({ active = "home", decisions = 0, renderLink, onMore }: { active?: Section | "more"; decisions?: number; renderLink?: LinkRenderer; onMore?: () => void }) {
  const tabs: { id: Section | "more"; label: string; icon: typeof HomeIcon }[] = [
    { id: "home", label: "Home", icon: HomeIcon },
    { id: "portfolio", label: "Portfolio", icon: WalletIcon },
    { id: "decisions", label: "Decisions", icon: CheckIcon },
    { id: "agents", label: "Agents", icon: UsersIcon },
    { id: "more", label: "More", icon: MoreHorizontalIcon },
  ]
  return (
    <nav className="grid shrink-0 grid-cols-5 border-t bg-background/95 pb-[env(safe-area-inset-bottom)] backdrop-blur">
      {tabs.map((t) => {
        const cls = cn("relative flex flex-col items-center gap-1 py-2 text-xs font-medium text-muted-foreground transition-colors", active === t.id && "text-foreground")
        const body = (
          <>
            <t.icon className="size-5" />
            {t.label}
            {t.id === "decisions" && decisions > 0 && <span className="absolute top-1 left-1/2 ml-2 rounded-full bg-primary px-1.5 text-[10px] leading-4 text-primary-foreground">{decisions}</span>}
          </>
        )
        if (t.id === "more") return <button key={t.id} type="button" className={cls} aria-current={active === "more" ? "page" : undefined} onClick={onMore}>{body}</button>
        const link = renderLink?.(t.id)
        return link ? React.cloneElement(link as React.ReactElement<Record<string, unknown>>, { key: t.id, className: cls, "aria-current": active === t.id ? "page" : undefined, children: body }) : <button key={t.id} type="button" className={cls}>{body}</button>
      })}
    </nav>
  )
}
