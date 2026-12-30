/** The Assistant page: the list of conversations and the open one. */
import { useMemo, useState } from "react"
import { ArchiveIcon, ArchiveRestoreIcon, ChevronLeftIcon, MoreHorizontalIcon, PencilIcon, SearchIcon, SquarePenIcon } from "lucide-react"
import { Button } from "@/ds/ui/button"
import { Surface } from "@/ds/blocks/capital-dialogs"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/ds/ui/dropdown-menu"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/ds/ui/empty"
import { Input } from "@/ds/ui/input"
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/ds/ui/input-group"
import { Skeleton } from "@/ds/ui/skeleton"
import { ToggleGroup, ToggleGroupItem } from "@/ds/ui/toggle-group"
import { Panels } from "@/ds/blocks/panels"
import { ToneBadge } from "@/ds/identity/status-badge"
import { useIsMobile } from "@/ds/hooks/use-mobile"
import { NotLoaded, readFailed } from "@/app/data/not-loaded"
import { useCrumbs } from "@/app/shell/page-meta"
import { AssistantView } from "@/app/assistant/assistant-view"
import { turnOfConversation } from "@/app/assistant/turn"
import { useBridge } from "@/features/bridge/state"
import type { ReadAnswer } from "@/lib/runtime/client"
import { useCommand, useRead } from "@/lib/runtime/hooks"
import { useRuntime } from "@/lib/runtime/provider"
import { fmtDay, parseTs } from "@/lib/format"
import { cn } from "cn"

type Filter = "all" | "confirm" | "archived"
type ConversationSummary = ReadAnswer<"bridge_conversations">[number]

/** The day heading of a conversation: Today, Yesterday or the date. */
function dayOf(ts: string): string {
  const ms = parseTs(ts)
  if (ms === null) return "Earlier"
  const d = new Date(ms), today = new Date()
  const diff = Math.round((new Date(today.toDateString()).getTime() - new Date(d.toDateString()).getTime()) / 86_400_000)
  return diff === 0 ? "Today" : diff === 1 ? "Yesterday" : fmtDay(ts)
}

/** The hour and minute of a time, or nothing when it cannot be read. */
const timeOf = (ts: string) => { const ms = parseTs(ts); return ms === null ? "" : new Date(ms).toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }) }

/** The Assistant page (DECISIONS §14 A10): conversations on the left, the same Assistant full width with a centred column. */
export function AssistantPage() {
  useCrumbs([{ label: "Assistant" }])
  const mobile = useIsMobile()
  const { currentId, select } = useBridge()
  const [showList, setShowList] = useState(true)
  /** Shows a conversation (null: a new one) and, on a phone, leaves the list. */
  const open = (id: number | null) => { select(id); setShowList(false) }

  if (mobile) {
    return showList ? (
      <div className="flex h-full flex-col"><ConversationList onOpen={open} currentId={currentId} /></div>
    ) : (
      <div className="flex h-full min-h-0 flex-col">
        <div className="shrink-0 border-b px-2 py-1"><Button variant="ghost" size="sm" onClick={() => setShowList(true)}><ChevronLeftIcon />All conversations</Button></div>
        <div className="min-h-0 flex-1"><AssistantView variant="page" /></div>
      </div>
    )
  }
  return (
    <div className="h-full min-h-0 pt-2">
      <Panels id="assistant" panels={[
        { id: "conversations", size: "320px", min: "240px", className: "flex flex-col", content: <ConversationList onOpen={open} currentId={currentId} /> },
        { id: "conversation", min: "420px", content: <AssistantView variant="page" /> },
      ]} />
    </div>
  )
}

/** The conversations grouped by day, with search, filters and rename or archive. */
function ConversationList({ onOpen, currentId }: { onOpen: (id: number | null) => void; currentId: number | null }) {
  const [q, setQ] = useState("")
  const [filter, setFilter] = useState<Filter>("all")
  const list = useRead("bridge_conversations", { limit: 100, q: q || undefined, archived: filter === "archived" }, { every: 30, keep: true })
  const { live } = useBridge()
  const { connection } = useRuntime()
  const [renaming, setRenaming] = useState<ConversationSummary | null>(null)
  const archive = useCommand("bridge_archive_conversation")

  const rows = list.data ?? []
  const shown = filter === "confirm" ? rows.filter((c) => c.pending_actions > 0) : rows
  const groups = useMemo(() => shown.reduce<Record<string, ConversationSummary[]>>((acc, c) => { (acc[dayOf(c.updated_ts)] ??= []).push(c); return acc }, {}), [shown])
  const toConfirm = rows.filter((c) => c.pending_actions > 0).length

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-14 shrink-0 items-center justify-between border-b px-4">
        <h1 className="text-base font-medium">Conversations</h1>
        <Button variant="outline" size="sm" onClick={() => onOpen(null)}><SquarePenIcon />New</Button>
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-3 p-4">
      <InputGroup><InputGroupAddon><SearchIcon /></InputGroupAddon><InputGroupInput value={q} placeholder="Search conversations" onChange={(e) => setQ(e.target.value)} /></InputGroup>
      <ToggleGroup value={[filter]} onValueChange={(v) => v[0] && setFilter(v[0] as Filter)} variant="outline" size="sm" className="w-full">
        <ToggleGroupItem value="all" className="flex-auto">All</ToggleGroupItem>
        <ToggleGroupItem value="confirm" className="flex-auto">To confirm{toConfirm > 0 && filter !== "archived" ? ` · ${toConfirm}` : ""}</ToggleGroupItem>
        <ToggleGroupItem value="archived" className="flex-auto">Archived</ToggleGroupItem>
      </ToggleGroup>
      <div className="-mx-2 min-h-0 flex-1 overflow-y-auto px-2">
        {list.isPending ? (
          <div className="flex flex-col gap-2">{[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-12" />)}</div>
        ) : readFailed(list) ? (
          <NotLoaded what="The conversations" query={list} />
        ) : shown.length === 0 ? (
          <Empty className="py-8"><EmptyHeader><EmptyTitle>{q ? "No matches" : filter === "confirm" ? "Nothing to confirm" : filter === "archived" ? "No archived conversations" : "No conversations yet"}</EmptyTitle><EmptyDescription>{filter === "all" && !q ? "Start one with New, or from the Assistant panel on any page." : "Try another filter or search."}</EmptyDescription></EmptyHeader></Empty>
        ) : Object.entries(groups).map(([day, cs]) => (
          <div key={day} className="flex flex-col pb-3">
            <span className="px-2 pb-1 text-xs font-medium text-muted-foreground">{day}</span>
            {cs.map((c) => {
              const running = !!turnOfConversation(c.id, live, c.status)
              return (
                <div key={c.id} className={cn("group/row flex items-center gap-1 rounded-lg hover:bg-muted", c.id === currentId && "bg-muted")}>
                  <button type="button" onClick={() => onOpen(c.id)} className="flex min-w-0 flex-1 flex-col gap-0.5 px-2 py-2 text-left">
                    <span className="flex items-center gap-2">
                      <span className="min-w-0 flex-1 truncate text-sm font-medium">{c.title || "Untitled"}</span>
                      {running && <span className="size-1.5 shrink-0 rounded-full bg-success ds-breathe" aria-label="Turn running" />}
                      <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{timeOf(c.updated_ts)}</span>
                    </span>
                    <span className="flex items-center gap-2">
                      <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{c.last_message ? c.last_message.text : `${c.message_count} messages`}</span>
                      {c.pending_actions > 0 && <ToneBadge tone="warning">{c.pending_actions} to confirm</ToneBadge>}
                    </span>
                  </button>
                  <DropdownMenu>
                    <DropdownMenuTrigger render={<Button variant="ghost" size="icon-sm" aria-label={`Actions for ${c.title || "conversation"}`} className="mr-1 shrink-0 opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100 data-popup-open:opacity-100" disabled={!connection.reachable} />}><MoreHorizontalIcon /></DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      <DropdownMenuItem onClick={() => setRenaming(c)}><PencilIcon />Rename</DropdownMenuItem>
                      <DropdownMenuItem onClick={() => archive.mutate({ conversation_id: c.id, archived: !c.archived })}>{c.archived ? <><ArchiveRestoreIcon />Restore</> : <><ArchiveIcon />Archive</>}</DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>
              )
            })}
          </div>
        ))}
      </div>
      </div>
      <RenameDialog conversation={renaming} onClose={() => setRenaming(null)} />
    </div>
  )
}

/** The dialog that gives a conversation a new title. */
function RenameDialog({ conversation, onClose }: { conversation: ConversationSummary | null; onClose: () => void }) {
  const rename = useCommand("bridge_rename_conversation")
  const [title, setTitle] = useState("")
  const [prev, setPrev] = useState<number | null>(null)
  if (conversation && conversation.id !== prev) { setPrev(conversation.id); setTitle(conversation.title) }
  /** Sends the new title when it changed, then closes. */
  const save = () => {
    const t = title.trim()
    if (conversation && t && t !== conversation.title) rename.mutate({ conversation_id: conversation.id, title: t })
    onClose()
  }
  return (
    <Surface open={!!conversation} onOpenChange={(o) => !o && onClose()} title="Rename conversation" footer={<><Button variant="outline" onClick={onClose}>Cancel</Button><Button onClick={save} disabled={!title.trim()}>Save</Button></>}>
      <Input autoFocus value={title} aria-label="Title" onChange={(e) => setTitle(e.target.value)} onKeyDown={(e) => e.key === "Enter" && save()} />
    </Surface>
  )
}
