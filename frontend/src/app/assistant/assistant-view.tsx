/** The Assistant panel wired to the program. */
import { useCallback, useMemo, useState } from "react"
import { Link } from "react-router-dom"
import { AssistantPanel, type AssistantItem } from "@/ds/blocks/assistant"
import { Button } from "@/ds/ui/button"
import { NotLoaded, readFailed } from "@/app/data/not-loaded"
import { useBridge } from "@/features/bridge/state"
import { turnOfConversation } from "@/app/assistant/turn"
import type { ReadAnswer } from "@/lib/runtime/client"
import { useCommand, useRead } from "@/lib/runtime/hooks"
import { useRuntime } from "@/lib/runtime/provider"
import { fmtWhen } from "@/lib/format"
import { agentPath, instrumentPath, PATH } from "@/app/routes"
import { actionRows, actionTitle, confirmLabel, ORDER_COMMANDS } from "./describe"

type Message = ReadAnswer<"bridge_conversation">["messages"][number]

/** Where a reference the Assistant cites leads. */
function refLink(r: Message["refs"][number]): React.ReactElement | undefined {
  if (r.type === "ticker") return <Link to={instrumentPath(String(r.id))} />
  if (r.type === "agent") return <Link to={agentPath(String(r.id))} />
  if (r.type === "proposal") return <Link to={PATH.decisions} />
  if (r.type === "order" || r.type === "trade") return <Link to={PATH.markets} />
  return undefined
}

/** The agents the `@` menu offers. */
const AGENTS = ["portfolio_manager", "risk_analyst", "market_analyst", "technical_analyst", "fundamental_analyst", "sentiment_analyst"].map((actor) => ({ actor }))

const SUGGESTIONS = ["What changed since yesterday?", "Summarise today for me", "What is waiting for me?"]

/** The Assistant wired to the program: the same component in the right panel, the phone sheet and the Assistant page. */
export function AssistantView({ variant, onClose }: { variant: "panel" | "sheet" | "page"; onClose?: () => void }) {
  const { connection, health } = useRuntime()
  const { currentId, select, pageContext, contextLabel, live, pending, sending, send, retry, discard, seed } = useBridge()
  const list = useRead("bridge_conversations", { limit: 100, archived: false }, { every: 30 })
  const conv = useRead("bridge_conversation", { id: currentId ?? undefined, limit: 100 }, { every: 30, enabled: currentId !== null })
  const [dropped, setDropped] = useState<string | null>(null)
  const [seedLocal, setSeedLocal] = useState<{ text: string; nonce: number } | null>(null)
  const unreachable = !connection.reachable && !connection.booting
  const halted = !!health?.halted
  /** Why one action can't be confirmed now: a halt blocks only orders, an unreachable program blocks everything. */
  const blockedReason = useCallback((command: string): string | undefined =>
    unreachable ? "Runtime unreachable: actions are paused." : halted && ORDER_COMMANDS.has(command) ? "Trading is halted: orders can't be sent until you resume." : undefined, [unreachable, halted])

  const decide = useCommand("bridge_action_decide")
  // useCommand reports a refusal or an unreachable program, so a Stop that didn't work never goes unnoticed.
  const stop = useCommand("bridge_stop")

  const label = contextLabel(pageContext)
  const context = label && dropped !== label && variant !== "page" ? label : null
  const summaries = list.data ?? []
  const current = conv.data
  const turn = turnOfConversation(currentId, live, current?.status)

  const items = useMemo<AssistantItem[]>(() => {
    const out: AssistantItem[] = []
    for (const m of current?.messages ?? []) {
      const time = fmtWhen(m.ts)
      if (m.kind === "error") out.push({ kind: "error", id: `m${m.id}`, text: m.text, time })
      else if (m.author === "luca" || m.author === "user") out.push({ kind: "user", id: `m${m.id}`, text: m.text, time, context: contextLabel(m.context) ?? undefined })
      else if (m.kind === "agent_relay") out.push({ kind: "relay", id: `m${m.id}`, actor: m.author, text: m.text, time })
      else {
        if (m.text || m.refs.length) out.push({ kind: "assistant", id: `m${m.id}`, text: m.text, time, refs: m.refs.map((r) => ({ label: r.label ?? `${r.type} ${r.id}`, link: refLink(r) })) })
        if (m.action) {
          const a = m.action
          out.push({
            kind: "action",
            id: `a${a.id}`,
            status: a.status,
            summary: actionTitle(a),
            rows: actionRows(a),
            meta: a.capital ? "Capital action · also in Decisions" : undefined,
            reasons: a.status === "failed" ? a.result_reasons : a.preview && !a.preview.ok ? a.preview.reasons : undefined,
            confirmLabel: confirmLabel(a),
            onConfirm: () => decide.mutate({ action_id: a.id, decision: "confirm", confirm: true }),
            onDismiss: () => decide.mutate({ action_id: a.id, decision: "dismiss" }),
            busy: decide.isPending,
            blocked: a.status === "pending" ? blockedReason(a.command) : undefined,
          })
        }
      }
    }
    for (const p of pending.filter((p) => p.conversationId === currentId || (p.conversationId === null && currentId === null))) {
      out.push({ kind: "user", id: `p${p.key}`, text: p.text, time: p.failed ? "" : "Sending…", context: contextLabel(p.context) ?? undefined, failed: p.failed ?? undefined, onRetry: () => retry(p.key), onDiscard: () => discard(p.key) })
    }
    return out
  }, [current, pending, currentId, contextLabel, decide, retry, discard, blockedReason])

  const title = currentId === null ? "New conversation" : current?.title || summaries.find((c) => c.id === currentId)?.title || "Conversation"

  return (
    <AssistantPanel
      variant={variant}
      title={title}
      conversations={summaries.map((c) => ({ id: c.id, title: c.title || "Untitled", when: fmtWhen(c.updated_ts), running: !!turnOfConversation(c.id, live, c.status), pending: c.pending_actions }))}
      currentId={currentId}
      onSelect={select}
      onNew={() => select(null)}
      allLink={<Link to={PATH.assistant} />}
      openFullLink={<Link to={PATH.assistant} />}
      onClose={onClose}
      items={items}
      loading={currentId !== null && conv.isPending}
      unreachable={unreachable}
      running={turn ? (turn.status === "tool" && turn.tool ? `Using ${turn.tool}` : "Thinking…") : null}
      onStop={() => { if (currentId !== null) stop.mutate({ conversation_id: currentId }) }}
      context={context}
      onRemoveContext={() => setDropped(label)}
      agents={AGENTS}
      seed={seedLocal ?? seed}
      sending={sending}
      onSend={(text) => {
        setSeedLocal(null)
        void send(text, { context: context ? pageContext : null })
      }}
      empty={currentId !== null && readFailed(conv) ? <NotLoaded what="The conversation" query={conv} /> :
        <div className="flex flex-col gap-4">
          <div className="flex flex-col gap-1"><span className="text-base font-medium">Ask the Assistant</span><span className="text-sm text-muted-foreground">It reads the whole fund and uses the same commands as the interface. Actions on capital are only proposed: you confirm them.</span></div>
          <div className="flex flex-col items-start gap-2">{SUGGESTIONS.map((s) => <Button key={s} variant="outline" size="sm" className="font-normal" onClick={() => setSeedLocal({ text: s, nonce: Date.now() })}>{s}</Button>)}</div>
          <p className="text-xs text-muted-foreground">Messages carry the page you are on. Type @ to have the Assistant write to an agent.</p>
        </div>
      }
    />
  )
}
