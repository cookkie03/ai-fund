/** The bell with the messages of the inbox. */
import { Link } from "react-router-dom"
import { NotificationsPopover, type NotificationItem, type NotificationSeverity } from "@/ds/blocks/notifications"
import { useCommand, useRead } from "@/lib/runtime/hooks"
import { useRuntime } from "@/lib/runtime/provider"
import { fmtWhen } from "@/lib/format"
import { readFailed } from "@/app/data/not-loaded"
import { PATH, settingsPath } from "@/app/routes"

/** How urgent each kind of inbox message is; the others are information. */
const SEVERITY: Record<string, NotificationSeverity> = { halt: "critical", backup_error: "critical", error: "review", warning: "review", order_rejected: "review", alert: "review" }
const WHERE: Record<string, string> = { halt: "Trading", error: "Agents", backup_error: "Backups", order_rejected: "Orders", order_executed: "Orders", risk_limits_updated: "Risk limits", alert: "Alert" }

/** The bell, wired to the inbox. */
export function Notifications({ size }: { size?: "icon-sm" | "icon" }) {
  const inbox = useRead("inbox")
  const { connection } = useRuntime()
  const markRead = useCommand("mark_inbox_read")
  const items: NotificationItem[] = (inbox.data ?? []).map((i) => ({
    id: String(i.id),
    severity: SEVERITY[i.kind] ?? "info",
    title: i.text,
    where: WHERE[i.kind],
    time: fmtWhen(i.ts),
    unread: !i.read,
  }))
  return (
    <NotificationsPopover
      size={size}
      items={items}
      failed={readFailed(inbox)}
      disabled={!connection.reachable || markRead.isPending}
      onRead={(id) => markRead.mutate({ item_id: Number(id) })}
      onReadAll={() => items.filter((i) => i.unread).forEach((i) => markRead.mutate({ item_id: Number(i.id) }))}
      alertRulesLink={<Link to={settingsPath("alerts")} />}
      viewAllLink={<Link to={PATH.decisions} />}
    />
  )
}
