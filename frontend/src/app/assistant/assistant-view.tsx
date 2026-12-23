import { useCallback, useMemo, useState } from "react"
import { Link } from "react-router-dom"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { AssistantPanel, type AssistantItem } from "@/ds/blocks/assistant"
import { Button } from "@/ds/ui/button"
import { NotLoaded } from "@/app/data/not-loaded"
import { readFailed } from "@/app/data/read"
import { useBridge } from "@/features/bridge/state"
import { useConversation, useConversations } from "@/features/bridge/hooks"
import { turnOfConversation } from "@/app/assistant/turn"
import type { BridgeMessage, MessageRef } from "@/features/bridge/types"
import { useRuntime } from "@/lib/runtime/provider"
import { CommandRefused, useCommand } from "@/lib/runtime/hooks"
import { COCKPIT_TOPIC } from "@/features/office/api"
import { resolveActor } from "@/ds/identity/agent-avatar"
import { fmtWhen, isSymbol } from "@/lib/format"
import { agentPath, instrumentPath, PATH } from "@/app/routes"
import { actionRows, actionTitle, confirmLabel, ORDER_COMMANDS } from "./describe"
import { toast } from "sonner"

/** Where a reference the Assistant cites leads. */
export function refLink(r: MessageRef): React.ReactElement | undefined {
  if (r.type === "ticker") return <Link to={instrumentPath(r.id)} />
  if (r.type === "agent") return <Link to={agentPath(r.id)} />
  if (r.type === "proposal") return <Link to={PATH.decisions} />
  if (r.type === "order" || r.type === "trade") return <Link to={PATH.markets} />
  if (r.type === "position") return <Link to={PATH.portfolio} />
  return undefined
}

const AGENT_IDS = ["portfolio_manager", "risk_manager", "risk_analyst", "market_analyst", "technical_analyst", "fundamental_analyst", "sentiment_analyst"]
const AGENTS = AGENT_IDS.map((actor) => ({ actor }))

/** The first `@agent` in a message, if it names a core agent or an instrument desk (`@ticker:AAPL`). */
export function mentionedAgent(text: string): string | null {
  const m = /(?:^|\s)@([a-z_]+(?::[a-z0-9.]+)?)(?=\s|$)/i.exec(text)
  if (!m) return null
  const [name, sym] = m[1].split(":")
  if (sym !== undefined) return name.toLowerCase() === "ticker" && isSymbol(sym.toUpperCase()) ? `ticker:${sym.toUpperCase()}` : null
  return AGENT_IDS.includes(name.toLowerCase()) ? name.toLowerCase() : null
}

const SUGGESTIONS = ["What changed since yesterday?", "Summarise today for me", "What is waiting for me?"]

/** The Assistant wired to the Runtime: the same component in the right panel, the phone sheet and the Assistant page. */
export function AssistantView({ variant, onClose }: { variant: "panel" | "sheet" | "page"; onClose?: () => void }) {
  const { client, connection, health } = useRuntime()
  const qc = useQueryClient()
  const bridge = useBridge()
  const { currentId, select, availability, endpoint, pageContext, contextLabel, live, pending, sending, send, retry, discard, seed } = bridge
  const list = useConversations()
  const conv = useConversation(currentId)
  const [dropped, setDropped] = useState<string | null>(null)
  const [seedLocal, setSeedLocal] = useState<{ text: string; nonce: number } | null>(null)
  const unreachable = !connection.reachable && !connection.booting
  const halted = !!health?.halted
  /** Why one action can't be confirmed now: a halt blocks only orders, an unreachable Runtime blocks everything. */
  const blockedReason = useCallback((command: string): string | undefined =>
    unreachable ? "Runtime unreachable: actions are paused." : halted && ORDER_COMMANDS.has(command) ? "Trading is halted: orders can't be sent until you resume." : undefined, [unreachable, halted])

  const decide = useMutation({
    mutationFn: async ({ id, decision }: { id: number; decision: "confirm" | "dismiss" }) => {
      const res = await client.command("bridge_action_decide", { action_id: id, decision, confirm: decision === "confirm" })
      if (!res.ok) throw new CommandRefused(res.reasons)
      return res
    },
    onError: (e) => toast.error("The Runtime refused the action", { description: e instanceof CommandRefused ? e.reasons.join(" · ") : String(e) }),
    onSettled: () => qc.invalidateQueries({ queryKey: ["bridge"] }),
  })
  // Without the Bridge, `@agent` writes straight into that agent's cockpit chat (the panel promises it).
  const say = useCommand("say", { invalidate: [["cycles"], ["office", "chat"]] })
  const sayDirect = (text: string) => {
    const agent = mentionedAgent(text)
    if (!agent) {
      toast.error("Start with @agent: without the Assistant, messages go straight to one agent.")
      setSeedLocal({ text, nonce: Date.now() })
      return
    }
    const clean = text.replace(new RegExp(`(^|\\s)@${agent.replace(/[.]/g, "\\.")}(?=\\s|$)`, "i"), " ").trim()
    say.mutate({ agent, chat: COCKPIT_TOPIC, text: clean }, {
      onSuccess: () => toast.success(`Sent to the ${resolveActor(agent).name}`),
      onError: () => setSeedLocal({ text, nonce: Date.now() }),
    })
  }
  // useCommand reports a refusal or an unreachable Runtime, so a Stop that didn't work never goes unnoticed.
  const stop = useCommand("bridge_stop", { invalidate: [["bridge"]] })

  const label = contextLabel(pageContext)
  const context = label && dropped !== label && variant !== "page" ? label : null
  const summaries = list.data?.state === "ok" ? list.data.data : []
  const current = conv.data?.state === "ok" ? conv.data.data : null
  const turn = turnOfConversation(currentId, live, current?.status)

  const items = useMemo<AssistantItem[]>(() => {
    const out: AssistantItem[] = []
    const msgs: BridgeMessage[] = current?.messages ?? []
    for (const m of msgs) {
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
            onConfirm: () => decide.mutate({ id: a.id, decision: "confirm" }),
            onDismiss: () => decide.mutate({ id: a.id, decision: "dismiss" }),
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
      title={availability === "unavailable" ? "Messages to agents" : title}
      conversations={summaries.map((c) => ({ id: c.id, title: c.title || "Untitled", when: fmtWhen(c.updated_ts), running: !!turnOfConversation(c.id, live, c.status), pending: c.pending_actions }))}
      currentId={currentId}
      onSelect={select}
      onNew={() => select(null)}
      allLink={<Link to={PATH.assistant} />}
      openFullLink={<Link to={PATH.assistant} />}
      onClose={onClose}
      items={items}
      loading={currentId !== null && conv.isPending}
      unavailable={availability === "unavailable" ? endpoint ?? "its conversations" : null}
      unreachable={unreachable}
      running={turn ? (turn.status === "tool" && turn.tool ? `Using ${turn.tool}` : "Thinking…") : null}
      onStop={() => { if (currentId !== null) stop.mutate({ conversation_id: currentId }) }}
      context={context}
      onRemoveContext={() => setDropped(label)}
      agents={AGENTS}
      seed={seedLocal ?? seed}
      sending={availability === "unavailable" ? say.isPending : sending}
      onSend={(text) => {
        setSeedLocal(null)
        if (availability === "unavailable") return sayDirect(text)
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
