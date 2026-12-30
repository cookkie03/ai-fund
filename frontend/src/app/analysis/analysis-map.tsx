/** The map of one analysis of an instrument: who spoke to whom and how it ended. */
import { useState } from "react"
import { Link } from "react-router-dom"
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/ds/ui/card"
import { NativeSelect, NativeSelectOption } from "@/ds/ui/native-select"
import { Skeleton } from "@/ds/ui/skeleton"
import { AgentAvatar, resolveActor } from "@/ds/identity/agent-avatar"
import { ToneBadge } from "@/ds/identity/status-badge"
import type { ReadAnswer } from "@/lib/runtime/client"
import { useRead } from "@/lib/runtime/hooks"
import { fmtWhen } from "@/lib/format"
import { STATUS_LABEL } from "@/lib/orders"
import { NotLoaded, readFailed } from "@/app/data/not-loaded"
import { OUTCOME } from "@/app/timeline/events"
import { PATH } from "@/app/routes"
import { cn } from "cn"

type AnalysisMapData = ReadAnswer<"analysis_map">

const NODE_HEIGHT = 56
const ROW_HEIGHT = 72
/** Four columns, as a share of the width: specialists, the instrument's agent, who decides, the outcome. */
const NODE_WIDTH = 20
const COLUMN_LEFT = [0, 26.6, 53.3, 80]
const OUTCOME_NODE = "outcome"

type Place = { left: number; top: number }

/** The display name of an agent. */
const nameOf = (agent: string) => resolveActor(agent).name
/** "1 message", "2 messages". */
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`

/** Every agent with a stored message, tool call or decision in this analysis. */
function agentsOf(map: AnalysisMapData): string[] {
  const decidedBy = map.proposal?.decided_by
  return [...new Set([...map.links.flatMap((l) => [l.from, l.to]), ...map.tools.map((t) => t.agent), ...(decidedBy ? [decidedBy] : [])])]
}

/** The column of a node: specialists, the instrument's agent, who decides. */
function columnOf(agent: string): number {
  if (agent.startsWith("ticker:")) return 1
  return agent === "portfolio_manager" || resolveActor(agent).kind === "human" ? 2 : 0
}

/** Where each node goes: each column is centred on the tallest one. */
function layout(agents: string[]): { places: Map<string, Place>; height: number } {
  const columns = [0, 1, 2].map((column) => agents.filter((a) => columnOf(a) === column))
  columns.push([OUTCOME_NODE])
  const rows = Math.max(...columns.map((c) => c.length))
  const places = new Map<string, Place>()
  columns.forEach((nodes, column) =>
    nodes.forEach((node, i) => places.set(node, { left: COLUMN_LEFT[column], top: ((rows - nodes.length) / 2 + i) * ROW_HEIGHT })),
  )
  return { places, height: (rows - 1) * ROW_HEIGHT + NODE_HEIGHT }
}

/** How the analysis ended, in words, and why. */
function outcomeOf(map: AnalysisMapData): { title: string; why: string | null } {
  const { order, proposal } = map
  const why = map.stopped_because?.replace(/^Auto-deferred: (order not executed\. Reason: )?/, "") ?? proposal?.decision_reason ?? null
  if (order) {
    const state = order.approval_status === "pending" ? "waits for you" : order.approval_status === "rejected" ? "rejected" : (STATUS_LABEL[order.status] ?? order.status).toLowerCase()
    return { title: `${order.side === "sell" ? "Sell" : "Buy"} order #${order.id}: ${state}`, why }
  }
  if (!map.closed_ts) return { title: "Still running", why: null }
  return { title: (map.outcome && OUTCOME[map.outcome]) || map.outcome || "Closed", why }
}

/** Two agents that spoke, with the messages in each direction: one line on the map. */
type Pair = { a: string; b: string; ab: number; ba: number }

/** The links of the map joined by pair of agents. */
function pairsOf(map: AnalysisMapData): Pair[] {
  const pairs: Pair[] = []
  for (const { from, to, messages } of map.links) {
    const known = pairs.find((p) => (p.a === from && p.b === to) || (p.a === to && p.b === from))
    if (!known) pairs.push({ a: from, b: to, ab: messages, ba: 0 })
    else if (known.a === from) known.ab += messages
    else known.ba += messages
  }
  return pairs
}

/** One analysis at a time: who spoke to whom, what each agent used, how it ended (#69). Read-only. */
export function AnalysisMapCard({ symbol }: { symbol: string }) {
  const cycles = useRead("cycles", { ticker: symbol })
  const [chosen, setChosen] = useState<number | null>(null)
  const id = chosen ?? cycles.data?.[0]?.id ?? null
  const mapQ = useRead("analysis_map", { id: id ?? undefined }, { enabled: id !== null })
  const map = mapQ.data
  return (
    <Card>
      <CardHeader>
        <CardTitle>Map of the analysis</CardTitle>
        <CardDescription>Who spoke to whom, what each agent used and how it ended</CardDescription>
        {!!cycles.data?.length && (
          <CardAction>
            <NativeSelect size="sm" aria-label="Analysis" value={String(id)} onChange={(e) => setChosen(Number(e.target.value))}>
              {cycles.data.map((c) => <NativeSelectOption key={c.id} value={String(c.id)}>#{c.id} · {fmtWhen(c.opened_ts)}</NativeSelectOption>)}
            </NativeSelect>
          </CardAction>
        )}
      </CardHeader>
      <CardContent>
        {readFailed(cycles) ? <NotLoaded what="The analyses" query={cycles} />
          : cycles.data?.length === 0 ? <p className="text-sm text-muted-foreground">No analysis of {symbol} yet.</p>
          : readFailed(mapQ) ? <NotLoaded what="The map" query={mapQ} />
          : map ? <AnalysisMap key={map.id} map={map} />
          : <Skeleton className="h-64" />}
      </CardContent>
    </Card>
  )
}

/** The drawing on wide screens, the list of agents on phones, and the outcome. */
function AnalysisMap({ map }: { map: AnalysisMapData }) {
  const [selected, setSelected] = useState<string | null>(null)
  const agents = agentsOf(map)
  const pairs = pairsOf(map)
  const outcome = outcomeOf(map)
  if (agents.length === 0)
    return <p className="text-sm text-muted-foreground">{map.closed_ts ? "No message or tool call was stored for this analysis." : "The analysis has just started."} {outcome.title}.</p>
  const { places, height } = layout(agents)
  /** Selects a node, or clears the selection when it was already chosen. */
  const toggle = (node: string) => setSelected((now) => (now === node ? null : node))
  const decidedBy = map.proposal?.decided_by
  return (
    <div className="flex flex-col gap-4">
      <div className="relative hidden md:block" style={{ height }}>
        <svg aria-hidden className="absolute inset-0 size-full overflow-visible" viewBox={`0 0 100 ${height}`} preserveAspectRatio="none">
          {pairs.map((p) => <Line key={`${p.a} ${p.b}`} from={places.get(p.a)!} to={places.get(p.b)!} faded={!!selected && selected !== p.a && selected !== p.b} />)}
          {decidedBy && <Line from={places.get(decidedBy)!} to={places.get(OUTCOME_NODE)!} faded={!!selected && selected !== decidedBy && selected !== OUTCOME_NODE} />}
        </svg>
        {agents.map((a) => (
          <NodeBox key={a} place={places.get(a)!} pressed={selected === a} onClick={() => toggle(a)}>
            <AgentAvatar actor={a} size="sm" />
            <span className="line-clamp-2 min-w-0 text-sm font-medium">{nameOf(a)}</span>
          </NodeBox>
        ))}
        <NodeBox place={places.get(OUTCOME_NODE)!} pressed={selected === OUTCOME_NODE} onClick={() => toggle(OUTCOME_NODE)}>
          <span className="line-clamp-2 text-sm font-medium">{outcome.title}</span>
        </NodeBox>
      </div>

      <div className="flex flex-col">
        {!selected && <p className="hidden pb-3 text-sm text-muted-foreground md:block">Choose an agent to see its messages and the tools it used.</p>}
        {/* A phone has no room for the drawing: there the same facts are a list. */}
        {agents.map((a) => <div key={a} className={cn("border-t first:border-t-0", a !== selected && "md:hidden")}><AgentRow agent={a} map={map} pairs={pairs} /></div>)}
        <div className="flex flex-col gap-1 border-t py-3 text-sm">
          <span className="font-medium">{outcome.title}</span>
          {outcome.why && <span className="text-muted-foreground">{outcome.why}</span>}
          {map.order && <Link to={PATH.decisions} className="self-start text-xs text-muted-foreground hover:text-foreground hover:underline">Decisions</Link>}
          {!map.order && map.outcome === "accepted" && <span className="text-xs text-muted-foreground">No order is linked to this analysis: its order was stored before the link existed, or never created.</span>}
        </div>
      </div>
    </div>
  )
}

/** A node of the map, placed by hand, that can be pressed. */
function NodeBox({ place, pressed, onClick, children }: { place: Place; pressed: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button type="button" aria-pressed={pressed} onClick={onClick} style={{ left: `${place.left}%`, top: place.top, width: `${NODE_WIDTH}%`, height: NODE_HEIGHT }}
      className={cn("absolute flex items-center gap-2 rounded-lg border bg-card px-2.5 text-left hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none", pressed && "bg-muted")}>
      {children}
    </button>
  )
}

/** A line between the facing sides of two nodes, or around the left side when they are in the same column. */
function Line({ from, to, faded }: { from: Place; to: Place; faded: boolean }) {
  const [a, b] = from.left <= to.left ? [from, to] : [to, from]
  const y1 = a.top + NODE_HEIGHT / 2
  const y2 = b.top + NODE_HEIGHT / 2
  const x1 = a.left + NODE_WIDTH
  const sameColumn = a.left === b.left
  const x2 = sameColumn ? x1 : b.left
  const bend = sameColumn ? 4 : (x2 - x1) / 2
  const path = `M ${x1} ${y1} C ${x1 + bend} ${y1}, ${sameColumn ? x2 + bend : x2 - bend} ${y2}, ${x2} ${y2}`
  return <path d={path} fill="none" vectorEffect="non-scaling-stroke" strokeWidth={1.5} className={cn("stroke-muted-foreground/60", faded && "stroke-border")} />
}

/** One agent in words: who it spoke to, in which direction, and the tools it used. */
function AgentRow({ agent, map, pairs }: { agent: string; map: AnalysisMapData; pairs: Pair[] }) {
  const talks = pairs.flatMap((p) => (p.a === agent ? [{ other: p.b, sent: p.ab, received: p.ba }] : p.b === agent ? [{ other: p.a, sent: p.ba, received: p.ab }] : []))
  const tools = map.tools.filter((t) => t.agent === agent)
  return (
    <div className="flex items-start gap-3 py-3">
      <AgentAvatar actor={agent} size="sm" />
      <div className="flex min-w-0 flex-1 flex-col gap-1.5 text-sm">
        <span className="font-medium">{nameOf(agent)}</span>
        {talks.map((t) => (
          <span key={t.other} className="text-muted-foreground">
            {nameOf(t.other)}: {[t.sent > 0 ? `${plural(t.sent, "message")} sent` : null, t.received > 0 ? `${plural(t.received, "message")} received` : null].filter(Boolean).join(", ")}
          </span>
        ))}
        {tools.length > 0 && (
          <span className="flex flex-wrap gap-1">
            {tools.map((t) => <ToneBadge key={t.tool} tone={t.errors ? "warning" : "outline"}>{t.tool}{t.calls > 1 ? ` ×${t.calls}` : ""}{t.errors ? ` · ${t.errors} failed` : ""}</ToneBadge>)}
          </span>
        )}
        {talks.length === 0 && tools.length === 0 && <span className="text-muted-foreground">Took the decision; no message or tool call stored.</span>}
      </div>
    </div>
  )
}
