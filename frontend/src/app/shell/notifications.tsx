import { Link } from "react-router-dom"
import { NotificationsPopover, type NotificationItem, type NotificationSeverity } from "@/ds/blocks/notifications"
import { useInbox, useCommand } from "@/lib/runtime/hooks"
import { useRuntime } from "@/lib/runtime/provider"
import { fmtWhen } from "@/lib/format"
import { readFailed } from "@/app/data/read"
import { PATH, settingsPath } from "@/app/routes"

const SEVERITY: Record<string, NotificationSeverity> = { risk: "critical", halt: "critical", approval: "review", alert: "review", agent_error: "review" }
const WHERE: Record<string, string> = { risk: "Risk gate", approval: "Decisions", alert: "Alert", info: "Fund" }

/** The bell, wired to the Runtime inbox. */
export function Notifications({ size }: { size?: "icon-sm" | "icon" }) {
  const inbox = useInbox()
  const { connection } = useRuntime()
  const markRead = useCommand("mark_inbox_read", { invalidate: [["inbox"]] })
  const items: NotificationItem[] = (inbox.data ?? []).map((i) => ({
    id: String(i.id),
    severity: SEVERITY[i.kind] ?? "info",
    title: i.text,
    where: WHERE[i.kind],
    time: fmtWhen(i.ts),
    unread: !i.read,
    actions: i.kind === "approval" || i.kind === "risk" ? [{ label: "Open in Decisions", link: <Link to={PATH.decisions} /> }] : undefined,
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
