import { useMemo, useState } from "react"
import { Link, useSearchParams } from "react-router-dom"
import { MoreHorizontalIcon, PlusIcon } from "lucide-react"
import { Button } from "@/ds/ui/button"
import { Badge } from "@/ds/ui/badge"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/ds/ui/dropdown-menu"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/ds/ui/dialog"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/ds/ui/empty"
import { Field, FieldLabel } from "@/ds/ui/field"
import { Input } from "@/ds/ui/input"
import { Skeleton } from "@/ds/ui/skeleton"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/ds/ui/table"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/ds/ui/tabs"
import { Textarea } from "@/ds/ui/textarea"
import { ToggleGroup, ToggleGroupItem } from "@/ds/ui/toggle-group"
import { AgentAvatar, resolveActor } from "@/ds/identity/agent-avatar"
import { Delta } from "@/ds/identity/delta"
import { ToneBadge } from "@/ds/identity/status-badge"
import { ReasonDialog } from "@/ds/blocks/reason-dialog"
import { Panels } from "@/ds/blocks/panels"
import { useIsMobile } from "@/ds/hooks/use-mobile"
import { useMinWidth } from "@/ds/hooks/use-min-width"
import { useQueries } from "@tanstack/react-query"
import { useCommand, useRead } from "@/lib/runtime/hooks"
import { useRuntime } from "@/lib/runtime/provider"
import { orderBucket, WORKING_AT_BROKER, orderFigures, STATUS_LABEL } from "@/lib/orders"
import { fmtPrice, fmtQty, fmtWhen } from "@/lib/format"
import { PageAlerts } from "@/app/shell/page-alerts"
import { useCrumbs } from "@/app/shell/page-meta"
import { MissingReads, NotLoaded, readFailed } from "@/app/data/not-loaded"
import { OrderFlow } from "@/app/data/capital"
import { MarketChart, useHiddenAuthors, type ChartLevel } from "@/app/chart/market-chart"
import { instrumentPath } from "@/app/routes"
import { useUi } from "@/app/ui-state"
import { cn } from "cn"

/** The last hourly bars of each watched ticker, for its price and change. */
function useWatchBars(tickers: string[]) {
  const { client, target } = useRuntime()
  return useQueries({
    queries: tickers.map((ticker) => ({
      queryKey: ["bars", target.id, { ticker, timeframe: "1h", limit: 2 }],
      queryFn: () => client.read("bars", { ticker, timeframe: "1h", limit: 2 }),
      refetchInterval: 60_000,
    })),
  })
}

/** Markets — scan the watchlist and read any chart quickly; everything about one instrument stays on Instrument (DECISIONS §15). */
export function MarketsPage() {
  useCrumbs([{ label: "Markets" }])
  const mobile = useIsMobile()
  // With the Assistant open the right column needs a wider window (M9).
  const wide = useMinWidth(1280)
  const extraWide = useMinWidth(1600)
  const sideFits = extraWide || (wide && !useUi().assistantOpen)
  const [params, setParams] = useSearchParams()
  const { connection } = useRuntime()
  const watch = useRead("watchlist")
  const watchActivity = useRead("watchlist_activity", { limit: 12 })
  const symbols = useMemo(() => (watch.data ?? []).map((w) => w.ticker.toUpperCase()), [watch.data])
  const bars = useWatchBars(symbols)
  const positions = useRead("positions")
  const proposals = useRead("proposals", { status: "pending" })
  const orders = useRead("orders", { limit: 200 })
  const trades = useRead("trades", { limit: 200 })
  const brokerOrders = useRead("broker_orders", { status: "open", limit: 500 })
  const [filter, setFilter] = useState("")
  const [adding, setAdding] = useState(false)
  const [removing, setRemoving] = useState<string | null>(null)
  const [order, setOrder] = useState(false)
  const [levels, setLevels] = useState<ChartLevel[]>([])
  const [strike, setStrike] = useState<((id: string) => void) | null>(null)
  const [hidden, toggleHidden] = useHiddenAuthors()
  const [focus, setFocus] = useState<{ id: string; nonce: number } | null>(null)
  const [dock, setDock] = useState("open")
  const [scope, setScope] = useState<"this" | "all">("all")
  const remove = useCommand("remove_watchlist", { success: "Removed from the watchlist: the agents stop following it" })

  const selected = (params.get("t") ?? symbols[0] ?? "").toUpperCase()
  /** Shows the chart of a ticker and keeps it in the address. */
  const select = (t: string) => setParams((p) => { const n = new URLSearchParams(p); n.set("t", t); return n }, { replace: true })
  const held = new Set((positions.data ?? []).map((p) => p.ticker))
  const waiting = new Set((proposals.data ?? []).map((p) => p.ticker))
  const drawings = useRead("annotations", { ticker: selected }, { enabled: !!selected })
  const badgeReads = { positions, proposals, drawings }
  /** The last price of a watched ticker and its change from the bar before, in percent. */
  const quote = (t: string) => {
    const b = bars[symbols.indexOf(t)]?.data ?? []
    const last = b.at(-1)?.close ?? null, prev = b.length > 1 ? b[b.length - 2].close : null
    return { last, chg: last !== null && prev ? ((last - prev) / prev) * 100 : null }
  }
  const rows = (watch.data ?? []).filter((w) => !filter || w.ticker.toUpperCase().includes(filter.toUpperCase()))
  const cur = quote(selected)

  const allOrders = (orders.data ?? []).filter((o) => scope === "all" || o.ticker === selected)
  const groups = {
    pending: allOrders.filter((o) => orderBucket(o) === "pending"),
    filled: allOrders.filter((o) => o.status === "filled").slice(0, 20),
  }
  // What works at the broker comes from the broker: stops placed by hand are not among AI Fund's orders.
  const working = (brokerOrders.data ?? []).filter((o) => WORKING_AT_BROKER.has(o.status) && (scope === "all" || o.symbol === selected))
  const brokerUnread = readFailed(brokerOrders)
  // Orders AI Fund has not sent yet, for example because the market is closed.
  const unsent = allOrders.filter((o) => orderBucket(o) === "open" && o.status !== "submitted" && o.status !== "open")
  const tradeRows = (trades.data ?? []).filter((t) => scope === "all" || t.ticker === selected).slice(0, 20)
  // An unread list has no count: 0 would say that it is empty.
  /** The number shown on a tab, or a dash while the list is unknown. */
  const count = (query: { data: unknown }, n: number) => (query.data === undefined ? "—" : n)
  const authors = [...new Set(levels.map((l) => l.author))]

  const watchlist = (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex flex-col gap-2 p-4 pb-2">
        <div className="flex items-baseline gap-2"><h2 className="flex-1 text-base font-medium">Watchlist</h2><span className="text-xs text-muted-foreground">{watch.data ? rows.length : "—"} · shared with agents</span></div>
        <div className="flex gap-2"><Input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter" className="h-8 min-w-0" /><Button variant="outline" size="icon-sm" aria-label="Add to watchlist" onClick={() => setAdding(true)} disabled={!connection.reachable}><PlusIcon /></Button></div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        {watch.isPending && [0, 1, 2].map((i) => <Skeleton key={i} className="m-2 h-10" />)}
        {readFailed(watch) && <NotLoaded what="The watchlist" query={watch} />}
        {watch.data?.length === 0 && <Empty className="py-8"><EmptyHeader><EmptyTitle>The watchlist is empty</EmptyTitle><EmptyDescription>Add a symbol and say why to follow it: the agents analyse what is here.</EmptyDescription></EmptyHeader></Empty>}
        {!!watch.data?.length && rows.length === 0 && <p className="py-6 text-center text-sm text-muted-foreground">No symbol matches the filter.</p>}
        {rows.map((w) => {
          const t = w.ticker.toUpperCase(), q = quote(t)
          return (
            <div key={t} className={cn("group relative flex items-center rounded-lg hover:bg-muted", t === selected && "bg-muted")}>
              <button type="button" className="flex min-w-0 flex-1 items-center gap-2 p-2 text-left" title={`Why: ${w.note ?? "no reason given"} · added by ${addedByLabel(w.added_by)}`} onClick={() => select(t)}>
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="flex items-center gap-1.5 overflow-hidden"><span className="font-medium">{t}</span>{held.has(t) && <Badge variant="outline">Held</Badge>}{waiting.has(t) && <ToneBadge tone="warning">Proposal</ToneBadge>}</span>
                  <span className="truncate text-xs text-muted-foreground">{addedByLabel(w.added_by)} · {w.note ?? "no reason given"}</span>
                </span>
                <span className="flex flex-col items-end tabular-nums"><span className="text-sm">{q.last !== null ? fmtPrice(q.last) : "—"}</span>{q.chg !== null && <Delta value={q.chg} className="text-xs" />}</span>
              </button>
              <DropdownMenu>
                <DropdownMenuTrigger render={<Button variant="ghost" size="icon-sm" aria-label={`Actions for ${t}`} className="absolute right-1 bg-muted opacity-0 group-hover:opacity-100 data-popup-open:opacity-100" />}><MoreHorizontalIcon /></DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-52">
                  <DropdownMenuItem render={<Link to={instrumentPath(t)} />}>Open instrument</DropdownMenuItem>
                  <DropdownMenuItem onClick={() => { select(t); setOrder(true) }}>New order…</DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem variant="destructive" onClick={() => setRemoving(t)}>Remove from watchlist…</DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          )
        })}
        {readFailed(watchActivity) && <p className="mt-3 border-t px-2 pt-3 text-xs text-muted-foreground">Recent activity could not be loaded.</p>}
        {(watchActivity.data ?? []).length > 0 && (
          <div className="mt-3 border-t pt-3">
            <div className="mb-1.5 flex items-baseline justify-between px-2"><span className="text-xs font-medium">Recent activity</span><span className="text-[11px] text-muted-foreground">who · why</span></div>
            <div className="flex flex-col gap-2">
              {(watchActivity.data ?? []).map((a) => (
                <div key={a.id} className="flex flex-col gap-0.5 rounded-lg px-2 py-1.5 text-xs hover:bg-muted">
                  <span className="flex items-baseline gap-1.5"><span className={cn("font-medium", a.action === "remove" ? "text-destructive" : "text-success")}>{a.action === "remove" ? "Removed" : "Added"}</span><span className="font-medium">{a.ticker ?? "—"}</span><span className="ml-auto shrink-0 text-[11px] text-muted-foreground">{fmtWhen(a.ts)}</span></span>
                  <span className="text-muted-foreground"><span className="font-medium text-foreground">{addedByLabel(a.actor)}</span>{a.reason ? ` · ${a.reason}` : ""}</span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  )

  const header = selected ? (
    <div className="flex flex-wrap items-baseline gap-2.5">
      <span className="text-2xl font-semibold tracking-tight">{selected}</span>
      <span className="text-2xl font-semibold tabular-nums">{cur.last !== null ? `$${fmtPrice(cur.last)}` : "—"}</span>
      {cur.chg !== null && <Delta value={cur.chg} />}
      <span className="ml-auto flex gap-2 self-center">
        <Button variant="outline" size="sm" nativeButton={false} render={<Link to={instrumentPath(selected)} />}>Open instrument</Button>
        <Button size="sm" onClick={() => setOrder(true)}>New order</Button>
      </span>
    </div>
  ) : null

  const drawingsPanel = (
    <div className="flex flex-col gap-3">
      {authors.length === 0 && <p className="text-sm text-muted-foreground">{readFailed(drawings) ? "The drawings could not be loaded." : "No drawings yet. Draw on the chart to add yours: it is signed and streamed to the agents."}</p>}
      {authors.map((a) => (
        <div key={a} className={cn("flex flex-col gap-1.5", hidden.includes(a) && "opacity-50")}>
          <div className="flex items-center gap-2"><AgentAvatar actor={a} size="sm" /><span className="flex-1 text-sm font-medium">{resolveActor(a).name}</span><Button variant="ghost" size="xs" onClick={() => toggleHidden(a)}>{hidden.includes(a) ? "Show" : "Hide"}</Button></div>
          {levels.filter((l) => l.author === a).map((l) => (
            <div key={l.id} className="flex items-center gap-2 pl-8 text-sm">
              <span className="min-w-0 flex-1"><span>{l.label}</span>{l.price != null && <span className="text-muted-foreground tabular-nums"> · ${fmtPrice(l.price)}</span>}</span>
              <Button variant="ghost" size="xs" onClick={() => setFocus({ id: l.id, nonce: Date.now() })}>Focus</Button>
              {resolveActor(a).kind === "human" && strike && <Button variant="ghost" size="xs" onClick={() => strike(l.id)}>Remove</Button>}
            </div>
          ))}
        </div>
      ))}
    </div>
  )
  const activityPanel = <MarketsActivity symbol={selected} />

  const orderTable = (
    <Tabs value={dock} onValueChange={(v) => setDock(String(v))}>
      <div className="flex items-center gap-3">
        <TabsList><TabsTrigger value="open">Open {brokerUnread ? "—" : count(brokerOrders, working.length + unsent.length)}</TabsTrigger><TabsTrigger value="pending">Pending {count(orders, groups.pending.length)}</TabsTrigger><TabsTrigger value="filled">Filled {count(orders, groups.filled.length)}</TabsTrigger><TabsTrigger value="trades">Trades {count(trades, tradeRows.filter((t) => !t.closed_ts).length)}</TabsTrigger></TabsList>
        <ToggleGroup value={[scope]} onValueChange={(v) => v[0] && setScope(v[0] as typeof scope)} variant="outline" size="sm" className="ml-auto"><ToggleGroupItem value="this">{selected || "This"}</ToggleGroupItem><ToggleGroupItem value="all">All</ToggleGroupItem></ToggleGroup>
      </div>
      <TabsContent value="open">
        {brokerUnread ? <NotLoaded what="The orders at the broker" query={brokerOrders} /> : brokerOrders.isPending ? <Skeleton className="h-24" /> : working.length + unsent.length === 0 ? <p className="py-6 text-center text-sm text-muted-foreground">No open order at the broker.</p> : (
          <Table>
            <TableHeader><TableRow><TableHead>Order</TableHead><TableHead className="text-right">Qty</TableHead><TableHead className="text-right">Price</TableHead><TableHead>Status</TableHead></TableRow></TableHeader>
            <TableBody>{working.map((o) => (
              <TableRow key={o.id}>
                <TableCell><span className="flex flex-col"><span className="font-medium">{o.side === "sell" ? "Sell" : "Buy"} {o.order_type?.replace("_", " ")} · {o.symbol}</span><span className="text-xs text-muted-foreground">{o.ours ? "Sent by AI Fund" : o.parent_id ? "Linked to another order" : "Placed at the broker"}</span></span></TableCell>
                <TableCell className="text-right tabular-nums">{o.qty !== null ? fmtQty(o.qty - (o.filled_qty ?? 0)) : "—"}</TableCell>
                <TableCell className="text-right tabular-nums">{o.stop_price !== null ? `$${fmtPrice(o.stop_price)}` : o.limit_price !== null ? `$${fmtPrice(o.limit_price)}` : "market"}</TableCell>
                <TableCell><ToneBadge tone="outline">{o.status === "partially_filled" ? "Partially filled" : "Working"}</ToneBadge></TableCell>
              </TableRow>))}
              {unsent.map((o) => { const f = orderFigures(o); return (
                <TableRow key={`unsent-${o.id}`}>
                  <TableCell><span className="flex flex-col"><span className="font-medium">{o.side.toLowerCase() === "sell" ? "Sell" : "Buy"} {o.order_type} · {o.ticker}</span><span className="text-xs text-muted-foreground">Not sent to the broker yet</span></span></TableCell>
                  <TableCell className="text-right tabular-nums">{fmtQty(f.qty)}</TableCell>
                  <TableCell className="text-right tabular-nums">{f.entry !== null ? `$${fmtPrice(f.entry)}` : "market"}</TableCell>
                  <TableCell><ToneBadge tone="warning">{STATUS_LABEL[o.status] ?? o.status}</ToneBadge></TableCell>
                </TableRow>) })}</TableBody>
          </Table>
        )}
      </TabsContent>
      {(["pending", "filled"] as const).map((k) => (
        <TabsContent key={k} value={k}>
          {readFailed(orders) ? <NotLoaded what="The orders" query={orders} /> : orders.isPending ? <Skeleton className="h-24" /> : groups[k].length === 0 ? <p className="py-6 text-center text-sm text-muted-foreground">Nothing here.</p> : (
            <Table>
              <TableHeader><TableRow><TableHead>Order</TableHead><TableHead className="text-right">Qty</TableHead><TableHead className="text-right">Price</TableHead><TableHead>Status</TableHead><TableHead /></TableRow></TableHeader>
              <TableBody>{groups[k].map((o) => { const f = orderFigures(o); return (
                <TableRow key={o.id}>
                  <TableCell><span className="flex flex-col"><span className="font-medium">{o.side.toLowerCase() === "sell" ? "Sell" : "Buy"} {o.order_type} · {o.ticker}</span><span className="text-xs text-muted-foreground">{o.approval_status === "auto" ? "Auto-approved" : o.approval_status === "approved" ? "Approved by you" : o.approval_status === "pending" ? "Waits for you" : o.approval_status}</span></span></TableCell>
                  <TableCell className="text-right tabular-nums">{fmtQty(f.qty)}</TableCell>
                  <TableCell className="text-right tabular-nums">{f.entry !== null ? `$${fmtPrice(f.entry)}` : f.stop !== null ? `$${fmtPrice(f.stop)}` : "market"}</TableCell>
                  <TableCell><ToneBadge tone={o.status === "filled" ? "success" : k === "pending" ? "warning" : "outline"}>{k === "pending" ? "To approve" : STATUS_LABEL[o.status] ?? o.status}</ToneBadge></TableCell>
                  <TableCell className="text-right">{k === "pending" && <Button variant="outline" size="xs" nativeButton={false} render={<Link to="/decisions" />}>Decide</Button>}</TableCell>
                </TableRow>) })}</TableBody>
            </Table>
          )}
        </TabsContent>
      ))}
      <TabsContent value="trades">
        {readFailed(trades) ? <NotLoaded what="The trades" query={trades} /> : trades.isPending ? <Skeleton className="h-24" /> : tradeRows.length === 0 ? <p className="py-6 text-center text-sm text-muted-foreground">No trades.</p> : (
          <Table>
            <TableHeader><TableRow><TableHead>Trade</TableHead><TableHead className="text-right">Qty</TableHead><TableHead className="text-right">Entry → exit</TableHead><TableHead>Status</TableHead></TableRow></TableHeader>
            <TableBody>{tradeRows.map((t) => (
              <TableRow key={t.id}><TableCell className="font-medium">{t.ticker}</TableCell><TableCell className="text-right tabular-nums">{fmtQty(t.qty)}</TableCell><TableCell className="text-right tabular-nums">${fmtPrice(t.entry_price)} → {t.exit_price != null ? `$${fmtPrice(t.exit_price)}` : "open"}</TableCell><TableCell><ToneBadge tone={t.closed_ts ? "muted" : "outline"}>{t.closed_ts ? "Closed" : "Open"}</ToneBadge></TableCell></TableRow>
            ))}</TableBody>
          </Table>
        )}
      </TabsContent>
    </Tabs>
  )

  const dialogs = (
    <>
      {selected && <OrderFlow symbol={selected} price={cur.last} open={order} onOpenChange={setOrder} />}
      <AddWatch open={adding} onOpenChange={setAdding} />
      <ReasonDialog open={removing !== null} onOpenChange={(o) => !o && setRemoving(null)} title={`Remove ${removing ?? ""} from the watchlist?`} description="The agents stop following it." confirmLabel="Remove" destructive busy={remove.isPending} onSubmit={() => removing && remove.mutate({ ticker: removing }, { onSuccess: () => setRemoving(null) })} />
    </>
  )

  if (mobile) {
    return (
      <div className="flex flex-col gap-4 p-4">
        <PageAlerts />
        <MissingReads reads={{ watchlist: watch, ...badgeReads }} />
        <div className="-mx-4 flex gap-1.5 overflow-x-auto px-4">{symbols.map((t) => { const q = quote(t); return <Button key={t} variant={t === selected ? "secondary" : "outline"} size="sm" className="h-auto shrink-0 flex-col items-start py-1.5" onClick={() => select(t)}><span>{t}</span>{q.chg !== null && <Delta value={q.chg} className="text-xs" />}</Button> })}</div>
        {header}
        {selected && <MarketChart symbol={selected} height={340} compact hiddenAuthors={hidden} focus={focus} onLevels={(l, s) => { setLevels(l); setStrike(() => s) }} />}
        <Tabs defaultValue="drawings"><TabsList><TabsTrigger value="drawings">Drawings</TabsTrigger><TabsTrigger value="orders">Orders</TabsTrigger><TabsTrigger value="activity">Activity</TabsTrigger></TabsList>
          <TabsContent value="drawings" className="mt-3">{drawingsPanel}</TabsContent><TabsContent value="orders" className="mt-3">{orderTable}</TabsContent><TabsContent value="activity" className="mt-3">{activityPanel}</TabsContent>
        </Tabs>
        {dialogs}
      </div>
    )
  }

  const chart = (
    <div className="flex h-full flex-col gap-3 p-4">
      {header}
      <div className="min-h-0 flex-1">
        {selected ? <MarketChart symbol={selected} height="100%" hiddenAuthors={hidden} focus={focus} onLevels={(l, s) => { setLevels(l); setStrike(() => s) }} /> : <Empty><EmptyHeader><EmptyTitle>Pick an instrument</EmptyTitle></EmptyHeader></Empty>}
      </div>
    </div>
  )
  const side = (
    <Tabs defaultValue="drawings" className="flex h-full min-h-0 flex-col p-4">
      <TabsList><TabsTrigger value="drawings">Drawings {count(drawings, levels.length)}</TabsTrigger><TabsTrigger value="activity">Activity</TabsTrigger></TabsList>
      <TabsContent value="drawings" className="mt-3 min-h-0 overflow-y-auto">{drawingsPanel}</TabsContent>
      <TabsContent value="activity" className="mt-3 min-h-0 overflow-y-auto">{activityPanel}</TabsContent>
    </Tabs>
  )
  const middle = (
    <Panels id="markets.middle" orientation="vertical" panels={[
      { id: "chart", size: "66%", min: "35%", content: chart },
      { id: "orders", size: "34%", min: "15%", className: "overflow-y-auto px-4 py-3", content: orderTable },
    ]} />
  )
  return (
    <div className="flex h-full min-h-0 flex-col gap-2 pt-2">
      <div className="flex flex-col gap-2 empty:hidden"><PageAlerts /><MissingReads reads={badgeReads} /></div>
      <div className="min-h-0 flex-1">
        <Panels id="markets" panels={[
          { id: "watchlist", size: "272px", min: "200px", content: watchlist },
          { id: "middle", min: "420px", block: false, content: middle },
          ...(sideFits ? [{ id: "side", size: "296px", min: "220px", content: side }] : []),
        ]} />
      </div>
      {dialogs}
    </div>
  )
}

/** The analyses of the chosen ticker: the one running and the last closed ones. */
function MarketsActivity({ symbol }: { symbol: string }) {
  const cycles = useRead("cycles", { ticker: symbol, limit: 10 }, { enabled: !!symbol })
  const list = cycles.data ?? []
  const running = list.find((c) => !c.closed_ts)
  if (readFailed(cycles)) return <NotLoaded what="The analyses" query={cycles} />
  return (
    <div className="flex flex-col gap-3">
      {running && <div className="rounded-xl p-3 ring-1 ring-border"><span className="flex items-center gap-2 text-sm font-medium"><span className="size-1.5 rounded-full bg-success ds-breathe" />Running now</span><span className="text-xs text-muted-foreground">Analysis #{running.id} · since {fmtWhen(running.opened_ts)}</span></div>}
      {list.filter((c) => c.closed_ts).slice(0, 5).map((c) => <div key={c.id} className="flex flex-col text-sm"><span>Analysis #{c.id}{c.outcome ? ` · ${c.outcome}` : ""}</span><span className="text-xs text-muted-foreground">{fmtWhen(c.closed_ts)}</span></div>)}
      {cycles.data && !list.length && <p className="text-sm text-muted-foreground">No analyses of {symbol} yet.</p>}
      {symbol && <Button variant="ghost" size="xs" className="self-start" nativeButton={false} render={<Link to={instrumentPath(symbol)} />}>Full timeline in the instrument</Button>}
    </div>
  )
}

/** The name shown for who added a ticker. */
function addedByLabel(actor: string): string {
  if (actor === "system:seed") return "Starter"
  return resolveActor(actor).name
}

/** The dialog that adds a ticker to the watchlist, with the reason to follow it. */
function AddWatch({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const [t, setT] = useState("")
  const [why, setWhy] = useState("")
  const add = useCommand("add_watchlist", { success: "Added: the agents start following it" })
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader><DialogTitle>Add to the watchlist</DialogTitle><DialogDescription>Shared with the agents: it becomes part of the universe they analyse.</DialogDescription></DialogHeader>
        <Field><FieldLabel>Symbol</FieldLabel><Input value={t} onChange={(e) => setT(e.target.value.toUpperCase())} placeholder="e.g. AAPL or BRK.B" /></Field>
        <Field><FieldLabel>Why follow it</FieldLabel><Textarea value={why} onChange={(e) => setWhy(e.target.value)} placeholder="Required — the agents read it." /></Field>
        <DialogFooter><Button variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button><Button disabled={!/^[A-Z0-9.]{1,12}$/.test(t) || why.trim().length < 3 || add.isPending} onClick={() => add.mutate({ ticker: t, note: why.trim() }, { onSuccess: () => { setT(""); setWhy(""); onOpenChange(false) } })}>Add</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
