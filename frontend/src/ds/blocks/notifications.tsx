import * as React from "react"
import { BellIcon } from "lucide-react"
import { ToneBadge, type Tone } from "@/ds/identity/status-badge"
import { Button } from "@/ds/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/ds/ui/popover"
import { ScrollArea } from "@/ds/ui/scroll-area"
import { ToggleGroup, ToggleGroupItem } from "@/ds/ui/toggle-group"
import { cn } from "cn"

export type NotificationSeverity = "critical" | "review" | "info"

export type NotificationItem = {
  id: string
  severity: NotificationSeverity
  title: string
  detail?: string
  where?: string
  time: string
  unread: boolean
  /** Quick actions: links rendered by the page (router), e.g. "Open in Decisions". */
  actions?: { label: string; link: React.ReactElement }[]
}

const SEVERITY: Record<NotificationSeverity, { label: string; badge: Tone; dot: string }> = {
  critical: { label: "Critical", badge: "destructive", dot: "bg-destructive" },
  review: { label: "Review", badge: "warning", dot: "bg-warning" },
  info: { label: "Info", badge: "secondary", dot: "bg-muted-foreground" },
}

/**
 * The bell in the top bar and the popover where every alert lives (DECISIONS D2, §13 S1):
 * unread count, severity filters, quick actions, Mark read, Mark all read, links to Alert rules and View all.
 */
export function NotificationsPopover({
  items,
  failed,
  onRead,
  onReadAll,
  disabled,
  alertRulesLink,
  viewAllLink,
  size = "icon-sm",
}: {
  items: NotificationItem[]
  /** The inbox could not be read: say so instead of "all caught up". */
  failed?: boolean
  onRead?: (id: string) => void
  onReadAll?: () => void
  disabled?: boolean
  alertRulesLink?: React.ReactElement
  viewAllLink?: React.ReactElement
  size?: "icon-sm" | "icon"
}) {
  const [filter, setFilter] = React.useState<"all" | NotificationSeverity>("all")
  const unread = items.filter((i) => i.unread).length
  const shown = items.filter((i) => filter === "all" || i.severity === filter)
  /** How many notifications a filter tab holds. */
  const count = (k: "all" | NotificationSeverity) => items.filter((i) => k === "all" || i.severity === k).length
  return (
    <Popover>
      <PopoverTrigger render={<Button variant="ghost" size={size} aria-label={`Notifications, ${unread} unread`} className="relative" />}>
        <BellIcon />
        {unread > 0 && <span className="absolute -top-0.5 -right-0.5 min-w-4 rounded-full bg-destructive px-1 text-center text-[10px] leading-4 font-medium text-white tabular-nums">{unread}</span>}
      </PopoverTrigger>
      <PopoverContent align="end" className="w-[420px] max-w-[calc(100vw-2rem)] gap-0 p-0">
        <div className="flex items-center gap-2 px-4 pt-3.5 pb-2.5">
          <span className="flex-1 text-base font-medium">Notifications</span>
          <Button variant="ghost" size="xs" onClick={onReadAll} disabled={disabled || unread === 0}>Mark all read</Button>
        </div>
        <ToggleGroup value={[filter]} onValueChange={(v) => v[0] && setFilter(v[0] as typeof filter)} variant="outline" size="sm" className="px-4 pb-2.5">
          {(["all", "critical", "review", "info"] as const).map((k) => (
            <ToggleGroupItem key={k} value={k}>{k === "all" ? "All" : SEVERITY[k].label} {count(k)}</ToggleGroupItem>
          ))}
        </ToggleGroup>
        <ScrollArea className="max-h-96 border-t">
          {shown.length === 0 && <p className="px-4 py-8 text-center text-sm text-muted-foreground">{failed ? "The notifications could not be loaded." : "You're all caught up."}</p>}
          {shown.map((n, i) => {
            const s = SEVERITY[n.severity]
            return (
              <div key={n.id} className={cn("flex gap-2.5 px-4 py-3", i > 0 && "border-t", !n.unread && "opacity-75")}>
                <span className={cn("mt-1.5 size-1.5 shrink-0 rounded-full", n.unread ? s.dot : "bg-muted-foreground")} />
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="flex items-center gap-1.5">
                    <ToneBadge tone={s.badge}>{s.label}</ToneBadge>
                    {n.where && <span className="text-xs text-muted-foreground">{n.where}</span>}
                    <span className="ml-auto text-xs text-muted-foreground tabular-nums">{n.time}</span>
                  </span>
                  <span className={cn("text-sm", n.unread ? "font-medium" : "text-muted-foreground")}>{n.title}</span>
                  {n.detail && <span className="text-xs text-muted-foreground">{n.detail}</span>}
                  {(n.actions?.length || n.unread) && (
                    <span className="mt-0.5 flex flex-wrap gap-1">
                      {n.actions?.map((a) => <Button key={a.label} variant="outline" size="xs" nativeButton={false} render={a.link}>{a.label}</Button>)}
                      {n.unread && <Button variant="ghost" size="xs" onClick={() => onRead?.(n.id)} disabled={disabled}>Mark read</Button>}
                    </span>
                  )}
                </div>
              </div>
            )
          })}
        </ScrollArea>
        <div className="flex justify-between border-t px-4 py-2.5">
          <Button variant="ghost" size="xs" nativeButton={!alertRulesLink} render={alertRulesLink}>Alert rules</Button>
          <Button variant="ghost" size="xs" nativeButton={!viewAllLink} render={viewAllLink}>View all</Button>
        </div>
      </PopoverContent>
    </Popover>
  )
}
