import { useState } from "react"
import { Link } from "react-router-dom"
import { Button } from "@/ds/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/ds/ui/card"
import { Input } from "@/ds/ui/input"
import { NativeSelect, NativeSelectOption } from "@/ds/ui/native-select"
import { Skeleton } from "@/ds/ui/skeleton"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/ds/ui/table"
import { AgentAvatar } from "@/ds/identity/agent-avatar"
import { Delta } from "@/ds/identity/delta"
import { useClosedTrades, type ClosedTradesFilters } from "@/features/portfolio/trade-reviews"
import { fmtDay } from "@/lib/format"
import { NotLoaded } from "@/app/data/not-loaded"
import { okData, readFailed } from "@/app/data/read"
import { TradeReviewsSheet } from "@/app/portfolio/trade-reviews"
import { EXIT } from "@/app/timeline/events"
import { PATH } from "@/app/routes"

const PAGE = 12
const NO_FILTERS: ClosedTradesFilters = { ticker: "", result: "", exit_reason: "", closed_from: "" }
const PERIODS = { "30": "Last 30 days", "90": "Last 90 days", "365": "Last year" }
const daysAgo = (days: string) => (days ? new Date(Date.now() - Number(days) * 86_400_000).toISOString().slice(0, 10) : "")

/** Portfolio › Performance: every closed trade, filtered by the Runtime, each with its reviews (#25). */
export function ClosedTrades() {
  const [filters, setFilters] = useState(NO_FILTERS)
  const [period, setPeriod] = useState("")
  const [limit, setLimit] = useState(PAGE)
  const [reviewing, setReviewing] = useState<{ id: number; ticker: string } | null>(null)
  const q = useClosedTrades(filters, limit)
  const read = okData(q.data)
  const filtered = Object.values(filters).some(Boolean)
  const change = (next: Partial<ClosedTradesFilters>) => { setFilters((now) => ({ ...now, ...next })); setLimit(PAGE) }
  const clear = () => { change(NO_FILTERS); setPeriod("") }
  const select = (label: string, value: string, options: Record<string, string>, any: string, onChange: (value: string) => void) => (
    <NativeSelect size="sm" aria-label={label} value={value} onChange={(e) => onChange(e.target.value)}>
      <NativeSelectOption value="">{any}</NativeSelectOption>
      {Object.entries(options).map(([id, text]) => <NativeSelectOption key={id} value={id}>{text}</NativeSelectOption>)}
    </NativeSelect>
  )
  return (
    <Card>
      <CardHeader><CardTitle>Closed trades{read ? ` · ${read.found}` : ""}</CardTitle><CardDescription>What happened, and how the agent and you judge the decision</CardDescription></CardHeader>
      <CardContent className="flex flex-col gap-3 px-0">
        <div className="flex flex-wrap items-center gap-2 px-6">
          <Input aria-label="Instrument" placeholder="Instrument" className="h-8 w-28 uppercase" value={filters.ticker} onChange={(e) => change({ ticker: e.target.value.trim().toUpperCase() })} />
          {select("Result", filters.result, { win: "Won", loss: "Lost" }, "Any result", (result) => change({ result }))}
          {select("Exit", filters.exit_reason, EXIT, "Any exit", (exit_reason) => change({ exit_reason }))}
          {select("Period", period, PERIODS, "Any time", (days) => { setPeriod(days); change({ closed_from: daysAgo(days) }) })}
          {filtered && <Button variant="ghost" size="sm" onClick={clear}>Clear</Button>}
        </div>
        {readFailed(q) ? <NotLoaded what="The trades" query={q} />
          : !read ? <Skeleton className="mx-6 h-24" />
          : read.found === 0 ? <p className="px-6 text-sm text-muted-foreground">{filtered ? "No closed trade matches the filters." : "No closed trades yet."}</p>
          : (
            <>
              <Table>
                <TableHeader><TableRow><TableHead className="pl-6">Instrument</TableHead><TableHead>Closed</TableHead><TableHead>Exit</TableHead><TableHead className="text-right">P&L</TableHead><TableHead className="text-right">R</TableHead><TableHead>Proposed by</TableHead><TableHead className="pr-6" /></TableRow></TableHeader>
                <TableBody>
                  {read.trades.map((t) => (
                    <TableRow key={t.id}>
                      <TableCell className="pl-6 font-medium">{t.ticker}</TableCell>
                      <TableCell className="text-muted-foreground">{fmtDay(t.closed_ts)}</TableCell>
                      <TableCell className="text-muted-foreground">{t.exit_reason ? EXIT[t.exit_reason] ?? t.exit_reason : "—"}</TableCell>
                      <TableCell className="text-right">{t.pnl !== null ? <Delta value={t.pnl} kind="amount" /> : "—"}</TableCell>
                      <TableCell className="text-right tabular-nums">{t.multiple?.toFixed(1) ?? "—"}</TableCell>
                      <TableCell>{t.proposed_by ? <AgentAvatar actor={t.proposed_by} size="sm" showName /> : "—"}</TableCell>
                      <TableCell className="pr-6 text-right"><Button variant="ghost" size="xs" onClick={() => setReviewing({ id: t.id, ticker: t.ticker })}>Reviews</Button><Button variant="ghost" size="xs" nativeButton={false} render={<Link to={`${PATH.decisions}?tab=history&instrument=${t.ticker}`} />}>Decision history</Button></TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              {read.found > read.trades.length && limit < 500 && <Button variant="ghost" size="sm" className="self-center" onClick={() => setLimit((n) => Math.min(n + PAGE, 500))}>Show older trades</Button>}
            </>
          )}
      </CardContent>
      <TradeReviewsSheet trade={reviewing} onClose={() => setReviewing(null)} />
    </Card>
  )
}
