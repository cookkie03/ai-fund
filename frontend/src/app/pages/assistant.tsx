import { useMemo, useState } from "react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { ArchiveIcon, ArchiveRestoreIcon, ChevronLeftIcon, MoreHorizontalIcon, PencilIcon, SearchIcon, SquarePenIcon } from "lucide-react"
import { toast } from "sonner"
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
import { useCrumbs } from "@/app/shell/page-meta"
import { AssistantView } from "@/app/assistant/assistant-view"
import { turnOfConversation } from "@/app/assistant/turn"
import { useBridge } from "@/features/bridge/state"
import { useConversations } from "@/features/bridge/hooks"
import type { ConversationSummary } from "@/features/bridge/types"
import { useRuntime } from "@/lib/runtime/provider"
import { CommandRefused } from "@/lib/runtime/hooks"
import { fmtDay, parseTs } from "@/lib/format"
import { cn } from "cn"

type Filter = "all" | "confirm" | "archived"

function dayOf(ts: string): string {
  const ms = parseTs(ts)
  if (ms === null) return "Earlier"
  const d = new Date(ms), today = new Date()
  const diff = Math.round((new Date(today.toDateString()).getTime() - new Date(d.toDateString()).getTime()) / 86_400_000)
  return diff === 0 ? "Today" : diff === 1 ? "Yesterday" : fmtDay(ts)
}

const timeOf = (ts: string) => { const ms = parseTs(ts); return ms === null ? "" : new Date(ms).toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }) }

function useConversationCommand(name: "bridge_rename_conversation" | "bridge_archive_conversation") {
  const { client } = useRuntime()
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async (payload: Record<string, unknown>) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const res = await client.command(name, payload as any)
      if (!res.ok) throw new CommandRefused(res.reasons)
      return res
    },
    onError: (e) => toast.error("The Runtime refused the command", { description: e instanceof CommandRefused ? e.reasons.join(" · ") : String(e) }),
    onSettled: () => qc.invalidateQueries({ queryKey: ["bridge"] }),
  })
}

/** The Assistant page (DECISIONS §14 A10): conversations on the left, the same Assistant full width with a centred column. */
export function AssistantPage() {
  useCrumbs([{ label: "Assistant" }])
  const mobile = useIsMobile()
  const { currentId, select } = useBridge()
  const [showList, setShowList] = useState(true)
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

function ConversationList({ onOpen, currentId }: { onOpen: (id: number | null) => void; currentId: number | null }) {
  const [q, setQ] = useState("")
  const [filter, setFilter] = useState<Filter>("all")
  const list = useConversations({ q, archived: filter === "archived" })
  const { live } = useBridge()
  const { connection } = useRuntime()
  const [renaming, setRenaming] = useState<ConversationSummary | null>(null)
  const archive = useConversationCommand("bridge_archive_conversation")

  const rows = list.data?.state === "ok" ? list.data.data : []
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
        ) : list.data?.state === "unavailable" ? (
          <Empty className="py-8"><EmptyHeader><EmptyTitle>Not available</EmptyTitle><EmptyDescription>The Runtime does not expose its conversations yet.</EmptyDescription></EmptyHeader></Empty>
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

function RenameDialog({ conversation, onClose }: { conversation: ConversationSummary | null; onClose: () => void }) {
  const rename = useConversationCommand("bridge_rename_conversation")
  const [title, setTitle] = useState("")
  const [prev, setPrev] = useState<number | null>(null)
  if (conversation && conversation.id !== prev) { setPrev(conversation.id); setTitle(conversation.title) }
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
