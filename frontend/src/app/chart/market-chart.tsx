import { useEffect, useMemo, useState } from "react"
import type { DrawingKind } from "lightweight-charts-drawing"
import { ChartNoAxesCombinedIcon, ChevronDownIcon, MinusIcon, MoreHorizontalIcon, MoveUpRightIcon, RectangleHorizontalIcon, Rows3Icon, SlashIcon } from "lucide-react"
import { Button } from "@/ds/ui/button"
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from "@/ds/ui/dropdown-menu"
import { Separator } from "@/ds/ui/separator"
import { Skeleton } from "@/ds/ui/skeleton"
import { ToggleGroup, ToggleGroupItem } from "@/ds/ui/toggle-group"
import { ChartView, type PriceMark } from "@/features/chart/chart-view"
import { MissingReads, readFailed } from "@/app/data/not-loaded"
import { chartAuthor } from "@/features/chart/chart-colors"
import { INDICATORS, KIND_LABEL, TIMEFRAMES, TOOLBAR_KINDS, fromAnnotation, loadPrefs, savePrefs, toRuntimeDrawing, type ChartDrawing, type IndicatorId } from "@/features/chart/chart-state"
import { orderBucket, orderFigures } from "@/lib/orders"
import { useCommand, useRead } from "@/lib/runtime/hooks"
import { useRuntime } from "@/lib/runtime/provider"

const TOOL_ICON: Partial<Record<DrawingKind, typeof SlashIcon>> = {
  "trend-line": SlashIcon,
  "horizontal-line": MinusIcon,
  ray: MoveUpRightIcon,
  rectangle: RectangleHorizontalIcon,
  "fib-retracement": Rows3Icon,
  "parallel-channel": ChartNoAxesCombinedIcon,
}
const MORE_KINDS = (Object.keys(KIND_LABEL) as DrawingKind[]).filter((k) => !TOOLBAR_KINDS.includes(k))

/** Authors whose drawings you hid, saved per browser and shared by Markets and Instrument. */
export function useHiddenAuthors(): [string[], (author: string) => void] {
  const [hidden, setHidden] = useState(() => loadPrefs().hiddenAuthors)
  /** Hides or shows the drawings of one author. */
  const toggle = (author: string) => setHidden((h) => {
    const next = h.includes(author) ? h.filter((x) => x !== author) : [...h, author]
    savePrefs({ hiddenAuthors: next })
    return next
  })
  return [hidden, toggle]
}

export type ChartLevel = { id: string; author: string; label: string; price: number | null; kind: DrawingKind; updated: string }

/**
 * The shared chart (DECISIONS §15 Q6, Q11, Q18, Q19): our toolbar from DS components on top of lightweight-charts,
 * whose own styling stays untouched; drawings by every agent and by the user, streamed and signed; order and trade levels.
 * Same on Markets and Instrument.
 */
export function MarketChart({ symbol, height, compact, hiddenAuthors = [], focus = null, onLevels }: { symbol: string; height: number | string; compact?: boolean; hiddenAuthors?: string[]; focus?: { id: string; nonce: number } | null; onLevels?: (levels: ChartLevel[], strike: (id: string) => void) => void }) {
  const { connection } = useRuntime()
  const writable = connection.reachable
  const [prefs, setPrefs] = useState(loadPrefs)
  const [tool, setTool] = useState<DrawingKind | null>(null)
  const [optimistic, setOptimistic] = useState<Record<string, ChartDrawing | null>>({})
  useEffect(() => savePrefs({ indicators: prefs.indicators, timeframe: prefs.timeframe }), [prefs.indicators, prefs.timeframe])
  useEffect(() => setTool(null), [symbol])

  const names = useMemo(() => INDICATORS.filter((s) => prefs.indicators.includes(s.id)).map((s) => s.request), [prefs.indicators])
  const range = { ticker: symbol, timeframe: prefs.timeframe ?? undefined, limit: 600 }
  // No `keep`: the bars of the previous ticker must never show under this one.
  const indicatorsQ = useRead("indicators", { ...range, names: (names.length ? names : ["ema20"]).join(",") })
  const barsQ = useRead("bars", range)
  const annotationsQ = useRead("annotations", { ticker: symbol })
  const orders = useRead("orders", { limit: 200 })
  const trades = useRead("trades", { limit: 200 })
  const timeframe = prefs.timeframe ?? indicatorsQ.data?.timeframe ?? "1h"

  const server = useMemo(() => (annotationsQ.data ?? []).map(fromAnnotation).filter((d): d is ChartDrawing => d !== null), [annotationsQ.data])
  useEffect(() => setOptimistic({}), [annotationsQ.dataUpdatedAt])
  const drawings = useMemo(() => {
    const map = new Map(server.map((d) => [d.id, d]))
    for (const [id, d] of Object.entries(optimistic)) {
      if (d === null) { const cur = map.get(id); if (cur) map.set(id, { ...cur, status: "struck", struckBy: "cockpit" }) } else map.set(id, d)
    }
    return [...map.values()].filter((d) => d.status === "active")
  }, [server, optimistic])

  const upsert = useCommand("upsert_annotation")
  const strike = useCommand("strike_annotation")
  /** Crosses a drawing out, hiding it at once. */
  const strikeId = (id: string) => { setOptimistic((o) => ({ ...o, [id]: null })); strike.mutate({ id }) }

  useEffect(() => {
    onLevels?.(drawings.map((d) => ({ id: d.id, author: d.author, label: d.text || KIND_LABEL[d.kind] || d.kind, price: d.points.length ? d.points[d.points.length - 1].price : null, kind: d.kind, updated: d.updatedAt })), strikeId)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [drawings])

  const marks = useMemo<PriceMark[]>(() => {
    const out: PriceMark[] = []
    const all = orders.data ?? []
    for (const t of trades.data ?? []) {
      if (t.ticker !== symbol || t.closed_ts) continue
      const entry = all.find((o) => o.id === t.entry_order_id)
      out.push({ id: `t${t.id}-e`, price: t.entry_price, title: `Entry ×${t.qty}`, tone: "entry" })
      if (entry) { const f = orderFigures(entry); if (f.tp) out.push({ id: `t${t.id}-tp`, price: f.tp, title: "TP", tone: "tp" }); if (f.stop) out.push({ id: `t${t.id}-sl`, price: f.stop, title: "SL", tone: "sl" }) }
    }
    for (const o of all) {
      if (o.ticker !== symbol) continue
      const b = orderBucket(o)
      if (b === "done") continue
      const f = orderFigures(o)
      const tag = b === "pending" ? `To approve #${o.id}` : `Order #${o.id}`
      if (f.entry) out.push({ id: `o${o.id}-e`, price: f.entry, title: tag, tone: "pending" })
      if (f.tp) out.push({ id: `o${o.id}-tp`, price: f.tp, title: `TP #${o.id}`, tone: "pending" })
      if (f.stop) out.push({ id: `o${o.id}-sl`, price: f.stop, title: `SL #${o.id}`, tone: "pending" })
    }
    return out
  }, [symbol, orders.data, trades.data])

  /** Shows or hides an indicator. */
  const toggleIndicator = (id: IndicatorId) => setPrefs((p) => ({ ...p, indicators: p.indicators.includes(id) ? p.indicators.filter((x) => x !== id) : [...p.indicators, id] }))
  const bars = barsQ.data ?? []

  return (
    <div className="flex min-w-0 flex-col gap-2" style={{ height }}>
      <div role="toolbar" aria-label="Chart tools" className="flex h-8 shrink-0 items-center gap-1.5 overflow-x-auto [scrollbar-width:none]">
        <ToggleGroup value={[timeframe]} onValueChange={(v) => v[0] && setPrefs((p) => ({ ...p, timeframe: v[0] }))} variant="outline" size="sm" aria-label="Timeframe">
          {TIMEFRAMES.map((tf) => <ToggleGroupItem key={tf.id} value={tf.id}>{tf.label}</ToggleGroupItem>)}
        </ToggleGroup>
        <DropdownMenu>
          <DropdownMenuTrigger render={<Button variant="outline" size="sm" />}>Indicators · {prefs.indicators.length}<ChevronDownIcon /></DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-72">
            <DropdownMenuGroup><DropdownMenuLabel>Shared catalog · the same the agents use</DropdownMenuLabel>
              {INDICATORS.map((s) => <DropdownMenuCheckboxItem key={s.id} checked={prefs.indicators.includes(s.id)} onCheckedChange={() => toggleIndicator(s.id)}><span className="flex flex-col"><span>{s.label}</span><span className="text-xs text-muted-foreground">{s.description}</span></span></DropdownMenuCheckboxItem>)}
            </DropdownMenuGroup>
          </DropdownMenuContent>
        </DropdownMenu>
        {compact ? (
          <DropdownMenu>
            <DropdownMenuTrigger render={<Button variant="outline" size="sm" className="ml-auto" disabled={!writable} />}>Draw<ChevronDownIcon /></DropdownMenuTrigger>
            <DropdownMenuContent align="end">{[...TOOLBAR_KINDS, ...MORE_KINDS].map((k) => <DropdownMenuItem key={k} onClick={() => setTool(k)}>{KIND_LABEL[k] ?? k}</DropdownMenuItem>)}</DropdownMenuContent>
          </DropdownMenu>
        ) : (
          <>
            <Separator orientation="vertical" className="mx-1 data-vertical:h-4 data-vertical:self-center" />
            <ToggleGroup value={tool ? [tool] : []} onValueChange={(v) => setTool((v[0] as DrawingKind) ?? null)} variant="outline" size="sm" aria-label="Drawing tools" disabled={!writable}>
              {TOOLBAR_KINDS.map((k) => { const I = TOOL_ICON[k] ?? SlashIcon; return <ToggleGroupItem key={k} value={k} aria-label={KIND_LABEL[k]} title={KIND_LABEL[k]}><I /></ToggleGroupItem> })}
            </ToggleGroup>
            <DropdownMenu>
              <DropdownMenuTrigger render={<Button variant="ghost" size="icon-sm" aria-label="More drawing tools" title="More drawing tools" disabled={!writable} />}><MoreHorizontalIcon /></DropdownMenuTrigger>
              <DropdownMenuContent align="start">{MORE_KINDS.map((k) => <DropdownMenuItem key={k} onClick={() => setTool(k)}>{KIND_LABEL[k] ?? k}</DropdownMenuItem>)}</DropdownMenuContent>
            </DropdownMenu>
          </>
        )}
      </div>
      <MissingReads reads={{ drawings: annotationsQ, "order levels": orders, "trade levels": trades }} />
      <div className="relative min-h-0 flex-1 overflow-hidden rounded-xl">
        {barsQ.isPending ? <Skeleton className="absolute inset-0" /> : bars.length === 0 ? (
          <div className="absolute inset-0 grid place-items-center rounded-xl bg-muted p-6 text-center text-sm text-muted-foreground">{connection.reachable ? (readFailed(barsQ) ? `The bars of ${symbol} could not be loaded.` : `No bars for ${symbol} yet.`) : "Bars come from the Runtime: the chart loads as soon as it is reachable."}</div>
        ) : (
          <ChartView
            key={symbol}
            className="absolute inset-0"
            symbol={symbol}
            timeframe={timeframe}
            bars={bars}
            indicators={indicatorsQ.data}
            enabled={prefs.indicators}
            drawings={drawings}
            hiddenAuthors={hiddenAuthors}
            highlightAuthor={null}
            focusDrawing={focus}
            marks={marks}
            tool={tool}
            interactive={writable}
            onToolChange={setTool}
            onCreate={(d) => {
              const now = new Date().toISOString()
              setOptimistic((o) => ({ ...o, [d.id]: { ...d, ticker: symbol, timeframe, author: "cockpit", status: "active", struckBy: null, createdAt: now, updatedAt: now } }))
              upsert.mutate({ id: d.id, ticker: symbol, timeframe, drawing: toRuntimeDrawing(d) })
            }}
            onUpdate={(d) => {
              const cur = drawings.find((x) => x.id === d.id)
              if (!cur || !chartAuthor(cur.author).human) return
              setOptimistic((o) => ({ ...o, [d.id]: { ...cur, points: d.points, updatedAt: new Date().toISOString() } }))
              upsert.mutate({ id: d.id, ticker: symbol, timeframe: cur.timeframe ?? timeframe, drawing: toRuntimeDrawing({ ...cur, points: d.points }) })
            }}
            onRemove={(id) => { const cur = drawings.find((x) => x.id === id); if (cur && chartAuthor(cur.author).human) strikeId(id) }}
          />
        )}
      </div>
    </div>
  )
}
