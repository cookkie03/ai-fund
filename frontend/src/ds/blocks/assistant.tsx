import * as React from "react"
import { ArrowUpIcon, CheckIcon, ChevronDownIcon, LinkIcon, Maximize2Icon, PaperclipIcon, PanelRightCloseIcon, PlusIcon, SquareIcon, SquarePenIcon, XIcon } from "lucide-react"
import { Message, MessageAvatar, MessageContent, MessageFooter, MessageHeader } from "@/ds/ui/message"
import { Bubble, BubbleContent } from "@/ds/ui/bubble"
import { Trace, TraceCollapsible, TraceCollapsibleContent, TraceCollapsibleTrigger, TraceDescription, TraceLine, TraceTitle } from "@/ds/ui/trace"
import { Attachment, AttachmentAction, AttachmentContent, AttachmentDescription, AttachmentGroup, AttachmentMedia, AttachmentTitle } from "@/ds/ui/attachment"
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupTextarea } from "@/ds/ui/input-group"
import { Popover, PopoverContent, PopoverTrigger } from "@/ds/ui/popover"
import { ScrollArea } from "@/ds/ui/scroll-area"
import { Alert, AlertDescription, AlertTitle } from "@/ds/ui/alert"
import { Button } from "@/ds/ui/button"
import { Badge } from "@/ds/ui/badge"
import { Card } from "@/ds/ui/card"
import { Kbd } from "@/ds/ui/kbd"
import { Skeleton } from "@/ds/ui/skeleton"
import { AgentAvatar, resolveActor } from "@/ds/identity/agent-avatar"
import { ToneBadge } from "@/ds/identity/status-badge"
import { cn } from "cn"

export type AssistantRef = { label: string; link?: React.ReactElement }
export type AssistantTrace = { title: string; time?: string; lines: { tool: string; detail?: string }[] }

export type AssistantItem =
  | { kind: "user"; id: string; text: string; time: string; context?: string; failed?: string[]; onRetry?: () => void; onDiscard?: () => void }
  | { kind: "assistant"; id: string; text?: string; time: string; refs?: AssistantRef[]; trace?: AssistantTrace }
  | { kind: "relay"; id: string; actor: string; text: string; time: string }
  | { kind: "error"; id: string; text: string; time: string }
  | {
      kind: "action"
      id: string
      status: "pending" | "confirmed" | "dismissed" | "executed" | "failed"
      summary: string
      rows?: [string, string][]
      meta?: string
      reasons?: string[]
      confirmLabel?: string
      onConfirm?: () => void
      onDismiss?: () => void
      busy?: boolean
      /** Why Confirm is off for this action right now (halt, unreachable Runtime). */
      blocked?: string
    }

export type AssistantConversation = { id: number; title: string; when: string; running?: boolean; pending?: number }
export type AssistantAgent = { actor: string; status?: string }

const ACTION_STATUS: Record<string, { label: string; tone: "warning" | "outline" | "success" | "destructive" | "muted" }> = {
  pending: { label: "To confirm", tone: "warning" },
  confirmed: { label: "Confirmed", tone: "outline" },
  executed: { label: "Done", tone: "success" },
  dismissed: { label: "Dismissed", tone: "muted" },
  failed: { label: "Failed", tone: "destructive" },
}

function ActionCard({ a, capitalOff, capitalReason }: { a: Extract<AssistantItem, { kind: "action" }>; capitalOff?: boolean; capitalReason?: string }) {
  const st = ACTION_STATUS[a.status] ?? ACTION_STATUS.pending
  const off = a.blocked ?? (capitalOff ? capitalReason ?? "" : undefined)
  return (
    <Card size="sm" className="w-full gap-3 p-4">
      <div className="flex items-center gap-2"><ToneBadge tone={st.tone}>{st.label}</ToneBadge>{a.meta && <span className="ml-auto text-xs text-muted-foreground">{a.meta}</span>}</div>
      <span className="text-sm font-medium">{a.summary}</span>
      {a.rows && a.rows.length > 0 && (
        <div className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm tabular-nums">
          {a.rows.map(([k, v]) => <React.Fragment key={k}><span className="text-xs text-muted-foreground">{k}</span><span className="text-right">{v}</span></React.Fragment>)}
        </div>
      )}
      {a.reasons && a.reasons.length > 0 && <ul className="text-xs text-destructive">{a.reasons.map((r) => <li key={r}>{r}</li>)}</ul>}
      {a.status === "pending" && (
        <>
          {off && <span className="text-xs text-destructive">{off}</span>}
          <div className="flex flex-wrap justify-end gap-2 border-t pt-3">
            <Button variant="ghost" size="sm" onClick={a.onDismiss} disabled={a.busy}>Dismiss</Button>
            <Button size="sm" onClick={a.onConfirm} disabled={a.busy || off !== undefined}>{a.confirmLabel ?? "Confirm"}</Button>
          </div>
        </>
      )}
    </Card>
  )
}

function TraceBlock({ t }: { t: AssistantTrace }) {
  return (
    <Trace>
      <TraceCollapsible>
        <TraceCollapsibleTrigger><TraceTitle>{t.title}</TraceTitle>{t.time && <TraceDescription>{t.time}</TraceDescription>}</TraceCollapsibleTrigger>
        <TraceCollapsibleContent>
          {t.lines.map((l, i) => <TraceLine key={i}><TraceTitle>{l.tool}</TraceTitle>{l.detail && <TraceDescription>{l.detail}</TraceDescription>}</TraceLine>)}
        </TraceCollapsibleContent>
      </TraceCollapsible>
    </Trace>
  )
}

function Item({ it, capitalOff, capitalReason }: { it: AssistantItem; capitalOff?: boolean; capitalReason?: string }) {
  if (it.kind === "user")
    return (
      <Message align="end">
        <MessageAvatar><AgentAvatar actor="user" size="sm" /></MessageAvatar>
        <MessageContent>
          {it.context && <Attachment size="xs"><AttachmentMedia><LinkIcon /></AttachmentMedia><AttachmentContent><AttachmentTitle>{it.context}</AttachmentTitle></AttachmentContent></Attachment>}
          <Bubble align="end"><BubbleContent>{it.text}</BubbleContent></Bubble>
          <MessageFooter className={cn(it.failed && "text-destructive")}>
            {it.failed ? <span className="flex items-center gap-1">Not sent · {it.failed[0]} {it.onRetry && <Button variant="ghost" size="xs" onClick={it.onRetry}>Retry</Button>}{it.onDiscard && <Button variant="ghost" size="xs" onClick={it.onDiscard}>Discard</Button>}</span> : it.time}
          </MessageFooter>
        </MessageContent>
      </Message>
    )
  if (it.kind === "relay")
    return (
      <Message>
        <MessageAvatar><AgentAvatar actor={it.actor} size="sm" /></MessageAvatar>
        <MessageContent>
          <MessageHeader>{resolveActor(it.actor).name} · relayed by the Assistant</MessageHeader>
          <Bubble variant="muted"><BubbleContent>{it.text}</BubbleContent></Bubble>
          <MessageFooter>{it.time}</MessageFooter>
        </MessageContent>
      </Message>
    )
  if (it.kind === "error")
    return <p className="text-xs text-destructive">{it.text} · {it.time}</p>
  if (it.kind === "action") return <ActionCard a={it} capitalOff={capitalOff} capitalReason={capitalReason} />
  return (
    <Message>
      <MessageAvatar><AgentAvatar actor="assistant" size="sm" /></MessageAvatar>
      <MessageContent className="items-start">
        {it.trace && <TraceBlock t={it.trace} />}
        {it.text && <Bubble variant="ghost" className="w-full"><BubbleContent className="whitespace-pre-wrap">{it.text}</BubbleContent></Bubble>}
        {it.refs && it.refs.length > 0 && <div className="flex flex-wrap gap-1">{it.refs.map((r) => <Badge key={r.label} variant="outline" render={r.link}>{r.label}</Badge>)}</div>}
        <MessageFooter className="px-0">{it.time}</MessageFooter>
      </MessageContent>
    </Message>
  )
}

/**
 * The Assistant: right panel on desktop (mirror of the sidebar), full-height sheet on phone, body of the Assistant page.
 * Keeps everything the old side Bridge did (DECISIONS §14 A0): conversation switcher, open in the page, page context,
 * @agent, tool traces, relayed replies, actions to confirm, references, Not sent with Retry, Stop, fallback.
 */
export function AssistantPanel({
  variant = "panel",
  title,
  conversations = [],
  currentId,
  onSelect,
  onNew,
  allLink,
  openFullLink,
  onClose,
  items,
  loading,
  empty,
  unavailable,
  unreachable,
  capitalOff,
  capitalReason,
  running,
  onStop,
  context,
  onRemoveContext,
  agents = [],
  seed,
  sending,
  onSend,
  model,
  effort,
  modelNote,
}: {
  variant?: "panel" | "sheet" | "page"
  title: string
  conversations?: AssistantConversation[]
  currentId?: number | null
  onSelect?: (id: number) => void
  onNew?: () => void
  allLink?: React.ReactElement
  openFullLink?: React.ReactElement
  onClose?: () => void
  items: AssistantItem[]
  loading?: boolean
  empty?: React.ReactNode
  unavailable?: string | null
  unreachable?: boolean
  capitalOff?: boolean
  capitalReason?: string
  running?: string | null
  onStop?: () => void
  context?: string | null
  onRemoveContext?: () => void
  agents?: AssistantAgent[]
  seed?: { text: string; nonce: number } | null
  sending?: boolean
  onSend?: (text: string) => void
  model?: string
  effort?: string
  modelNote?: string
}) {
  const [draft, setDraft] = React.useState("")
  const [atOpen, setAtOpen] = React.useState(false)
  const [swOpen, setSwOpen] = React.useState(false)
  const seen = React.useRef(0)
  React.useEffect(() => {
    if (seed && seed.nonce !== seen.current) {
      seen.current = seed.nonce
      setDraft(seed.text)
    }
  }, [seed])
  const send = () => {
    const t = draft.trim()
    if (!t || unreachable) return
    onSend?.(t)
    setDraft("")
  }
  const showStop = !!running && !draft.trim()
  const page = variant === "page"
  const col = page ? "mx-auto w-full max-w-3xl" : ""
  return (
    <aside aria-label="Assistant" className={cn("flex h-full min-h-0 flex-col text-foreground", variant === "panel" ? "bg-sidebar" : "bg-background", variant === "sheet" && "rounded-t-2xl")}>
      <div className="flex h-14 shrink-0 items-center gap-2 border-b pr-3 pl-4">
        <AgentAvatar actor="assistant" size="sm" />
        <Popover open={swOpen} onOpenChange={setSwOpen}>
          <PopoverTrigger render={<Button variant="ghost" size="sm" className="min-w-0 flex-1 justify-start px-1.5 font-medium" aria-label="Switch conversation" />}>
            <span className="truncate">{title}</span><ChevronDownIcon className="text-muted-foreground" />
          </PopoverTrigger>
          <PopoverContent align="start" className="w-80 gap-1 p-1.5">
            <Button variant="ghost" size="sm" className="justify-start" onClick={() => { onNew?.(); setSwOpen(false) }}><PlusIcon />New conversation</Button>
            <div className="my-1 h-px bg-border" />
            <span className="px-2 py-1 text-xs text-muted-foreground">Recent</span>
            <ScrollArea className="max-h-80">
              {conversations.slice(0, 8).map((c) => (
                <button key={c.id} type="button" onClick={() => { onSelect?.(c.id); setSwOpen(false) }} className={cn("flex w-full items-center gap-2 rounded-md px-2 py-2 text-left text-sm hover:bg-muted", c.id === currentId && "bg-muted")}>
                  <span className="min-w-0 flex-1 truncate">{c.title}</span>
                  {c.running && <span className="size-1.5 rounded-full bg-success ds-breathe" aria-label="Turn running" />}
                  {!!c.pending && <ToneBadge tone="warning">{c.pending} to confirm</ToneBadge>}
                  <span className="text-xs text-muted-foreground tabular-nums">{c.when}</span>
                </button>
              ))}
            </ScrollArea>
            {allLink && <Button variant="ghost" size="xs" className="self-start" nativeButton={false} render={allLink}>All conversations</Button>}
          </PopoverContent>
        </Popover>
        <Button variant="ghost" size="icon-sm" aria-label="New conversation" onClick={onNew}><SquarePenIcon /></Button>
        {!page && openFullLink && <Button variant="ghost" size="icon-sm" aria-label="Open in the Assistant page" nativeButton={false} render={openFullLink}><Maximize2Icon /></Button>}
        {!page && onClose && <Button variant="ghost" size="icon-sm" aria-label={variant === "sheet" ? "Close" : "Collapse the Assistant panel"} title={variant === "sheet" ? "Close" : "Collapse · ⌘J"} onClick={onClose}>{variant === "sheet" ? <XIcon /> : <PanelRightCloseIcon />}</Button>}
      </div>

      {unavailable && <Alert className="mx-4 mt-4 w-auto"><AlertTitle>Assistant not available</AlertTitle><AlertDescription>The Runtime does not expose {unavailable} yet. Messages with @agent still go straight to that agent.</AlertDescription></Alert>}
      {unreachable && <Alert variant="destructive" className="mx-4 mt-4 w-auto"><AlertTitle>Runtime unreachable</AlertTitle><AlertDescription>The conversation comes back as soon as it answers. Sending is paused.</AlertDescription></Alert>}

      <div className="flex min-h-0 flex-1 flex-col-reverse overflow-y-auto">
        <div className={cn("flex flex-col gap-4 p-4", col)}>
          {loading && <div className="flex flex-col gap-4" aria-label="Loading the conversation"><Skeleton className="h-12 w-2/3 self-end" /><Skeleton className="h-20 w-5/6" /><Skeleton className="h-10 w-1/2 self-end" /></div>}
          {!loading && items.length === 0 && empty}
          {items.map((it) => <Item key={it.id} it={it} capitalOff={capitalOff} capitalReason={capitalReason} />)}
          {running && <Message><MessageAvatar><AgentAvatar actor="assistant" size="sm" /></MessageAvatar><Trace><TraceLine status="running"><TraceTitle>{running}</TraceTitle></TraceLine></Trace></Message>}
        </div>
      </div>

      <div className={cn("relative shrink-0 px-4 pb-4", col)}>
        {atOpen && agents.length > 0 && (
          <div role="listbox" aria-label="Choose an agent" className="absolute inset-x-4 bottom-[calc(100%+8px)] z-10 flex flex-col rounded-xl bg-popover p-1.5 shadow-lg ring-1 ring-foreground/10">
            <span className="px-2 py-1 text-xs text-muted-foreground">The Assistant will write to</span>
            {agents.map((g) => (
              <button key={g.actor} type="button" className="flex items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-muted" onClick={() => { setDraft((d) => `@${g.actor} ${d.replace(/@$/, "")}`); setAtOpen(false) }}>
                <AgentAvatar actor={g.actor} size="sm" />{resolveActor(g.actor).name}{g.status && <span className="ml-auto text-xs text-muted-foreground">{g.status}</span>}
              </button>
            ))}
          </div>
        )}
        <InputGroup className="rounded-2xl bg-background">
          {context && (
            <InputGroupAddon align="block-start">
              <AttachmentGroup>
                <Attachment size="xs">
                  <AttachmentMedia><LinkIcon /></AttachmentMedia>
                  <AttachmentContent><AttachmentTitle>{context}</AttachmentTitle><AttachmentDescription>Page context</AttachmentDescription></AttachmentContent>
                  <AttachmentAction aria-label="Remove context" onClick={onRemoveContext}><XIcon /></AttachmentAction>
                </Attachment>
              </AttachmentGroup>
            </InputGroupAddon>
          )}
          <InputGroupTextarea
            rows={2}
            value={draft}
            disabled={unreachable}
            aria-label="Message the Assistant"
            placeholder={unreachable ? "Runtime unreachable: sending paused" : running ? "Reply — joins the next turn" : "Ask the Assistant, or @ to write to an agent"}
            className="max-h-36"
            onChange={(e) => { const v = e.target.value; setDraft(v); setAtOpen(/(^|\s)@$/.test(v)) }}
            onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send() } }}
          />
          <InputGroupAddon align="block-end">
            <InputGroupButton size="icon-xs" aria-label="Attach a file" disabled title="Attachments need the Runtime (not exposed yet)"><PaperclipIcon /></InputGroupButton>
            <InputGroupButton size="xs" aria-label="Write to an agent" disabled={unreachable} onClick={() => setAtOpen((o) => !o)}>@</InputGroupButton>
            {model && <InputGroupButton size="xs" disabled title={modelNote}>{model}</InputGroupButton>}
            {effort && <InputGroupButton size="xs" disabled title={modelNote}>{effort}</InputGroupButton>}
            <span className="ml-auto mr-1 text-xs text-muted-foreground"><Kbd>↵</Kbd></span>
            {showStop ? (
              <InputGroupButton variant="outline" size="icon-sm" className="rounded-full" aria-label="Stop the Assistant's turn" onClick={onStop}><SquareIcon /></InputGroupButton>
            ) : (
              <InputGroupButton variant="default" size="icon-sm" className="rounded-full" aria-label="Send" disabled={!draft.trim() || unreachable || sending} onClick={send}>{sending ? <CheckIcon /> : <ArrowUpIcon />}</InputGroupButton>
            )}
          </InputGroupAddon>
        </InputGroup>
      </div>
    </aside>
  )
}
