import * as React from "react"
import { Button } from "@/ds/ui/button"
import { Card, CardAction, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/ds/ui/card"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/ds/ui/empty"
import { Skeleton } from "@/ds/ui/skeleton"
import { Tabs, TabsList, TabsTrigger } from "@/ds/ui/tabs"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/ds/ui/tooltip"
import { ToneBadge, type Tone } from "@/ds/identity/status-badge"
import { cn } from "cn"

export type NeedKind = "critical" | "approve" | "pm" | "confirm" | "review" | "info"

export const NEED_LABEL: Record<NeedKind, { label: string; tone: Tone }> = {
  critical: { label: "Critical", tone: "destructive" },
  approve: { label: "To approve", tone: "warning" },
  pm: { label: "Waiting for PM", tone: "outline" },
  confirm: { label: "To confirm", tone: "warning" },
  review: { label: "Review", tone: "warning" },
  info: { label: "Info", tone: "muted" },
}

export type NeedAction = { label: string; primary?: boolean; destructive?: boolean; onClick?: () => void; link?: React.ReactElement; disabled?: string | boolean }

export type NeedItem = {
  id: string
  kind: NeedKind
  /** Which tab it belongs to. */
  group: "approve" | "confirm" | "alerts" | "pm"
  title: string
  detail?: string
  age: string
  actions: NeedAction[]
  onOpen?: () => void
}

/** One button of a row; a reason to be disabled shows as a tooltip. */
function ActionButton({ a }: { a: NeedAction }) {
  const btn = (
    <Button size="sm" variant={a.destructive ? "destructive" : a.primary ? "default" : "outline"} disabled={!!a.disabled} onClick={a.onClick} nativeButton={!a.link} render={a.link}>
      {a.label}
    </Button>
  )
  if (typeof a.disabled === "string") return <Tooltip><TooltipTrigger render={<span />}>{btn}</TooltipTrigger><TooltipContent>{a.disabled}</TooltipContent></Tooltip>
  return btn
}

/**
 * "Needs you": one inbox list, most urgent first (DECISIONS Q29, D2). Tabs with counts, each row = kind badge + what +
 * detail + age + two actions; `limit` rows then View all. A row opens its detail (Sheet) when the page gives `onOpen`.
 */
export function NeedsYouList({
  items,
  loading,
  missing,
  limit,
  viewAll,
  title = "Needs you",
  description,
  tabs = ["all", "approve", "pm", "confirm", "alerts"],
  bare,
}: {
  items: NeedItem[]
  loading?: boolean
  /** Notice shown when part of the list could not be read: then an empty list does not say "nothing". */
  missing?: React.ReactNode
  limit?: number
  viewAll?: React.ReactElement
  title?: string
  description?: string
  tabs?: ("all" | NeedItem["group"])[]
  bare?: boolean
}) {
  const [tab, setTab] = React.useState<string>("all")
  /** How many items a tab holds; "—" when nothing was found but part of the list is missing. */
  const count = (g: string) => items.filter((i) => g === "all" || i.group === g).length || (missing ? "—" : 0)
  const LABEL: Record<string, string> = { all: "All", approve: "To approve", pm: "Waiting for PM", confirm: "To confirm", alerts: "Alerts" }
  const shown = items.filter((i) => tab === "all" || i.group === tab)
  const rows = limit ? shown.slice(0, limit) : shown
  const body = (
    <>
      <Tabs value={tab} onValueChange={(v) => setTab(String(v))}>
        <TabsList className="max-w-full overflow-x-auto">
          {tabs.map((t) => <TabsTrigger key={t} value={t}>{LABEL[t]} <span className="text-muted-foreground tabular-nums">{count(t)}</span></TabsTrigger>)}
        </TabsList>
      </Tabs>
      <div className="mt-3 flex flex-col">
        {missing}
        {loading && [0, 1, 2].map((i) => <Skeleton key={i} className="my-2 h-12" />)}
        {!loading && !missing && rows.length === 0 && (
          <Empty className="py-8"><EmptyHeader><EmptyTitle>Nothing needs you</EmptyTitle><EmptyDescription>Agents will ask here when they propose a trade or need a confirmation.</EmptyDescription></EmptyHeader></Empty>
        )}
        {rows.map((it, i) => {
          const k = NEED_LABEL[it.kind]
          return (
            <div key={it.id} className={cn("flex flex-wrap items-center gap-3 py-3", i > 0 && "border-t")}>
              <ToneBadge tone={k.tone} className="shrink-0">{k.label}</ToneBadge>
              <button type="button" className="flex min-w-0 flex-1 flex-col text-left" onClick={it.onOpen} disabled={!it.onOpen}>
                <span className="truncate text-sm font-medium">{it.title}</span>
                {it.detail && <span className="truncate text-sm text-muted-foreground">{it.detail}</span>}
              </button>
              <span className="text-xs text-muted-foreground tabular-nums">{it.age}</span>
              <span className="flex gap-2">{it.actions.map((a) => <ActionButton key={a.label} a={a} />)}</span>
            </div>
          )
        })}
      </div>
    </>
  )
  if (bare) return <div>{body}</div>
  return (
    <Card>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
        <CardDescription>{description ?? (missing && items.length === 0 ? "Some items could not be loaded" : `${items.length} item${items.length === 1 ? "" : "s"}`)}</CardDescription>
        {viewAll && <CardAction><Button variant="ghost" size="sm" nativeButton={false} render={viewAll}>View all</Button></CardAction>}
      </CardHeader>
      <CardContent>{body}</CardContent>
      {limit && shown.length > limit && viewAll && <CardFooter><Button variant="ghost" size="sm" nativeButton={false} render={viewAll}>View all {shown.length}</Button></CardFooter>}
    </Card>
  )
}
