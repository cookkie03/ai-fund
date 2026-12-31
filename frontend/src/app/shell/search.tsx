/** The search box for instruments. */
import { useEffect, useMemo, useState } from "react"
import { useNavigate } from "react-router-dom"
import { SearchIcon } from "lucide-react"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/ds/ui/dialog"
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/ds/ui/input-group"
import { Item, ItemContent, ItemDescription, ItemTitle } from "@/ds/ui/item"
import { ScrollArea } from "@/ds/ui/scroll-area"
import { useRead } from "@/lib/runtime/hooks"
import { MissingReads, readFailed } from "@/app/data/not-loaded"
import { instrumentPath } from "@/app/routes"

/** ⌘K: jump to any instrument you hold or watch, or type a symbol to open it. */
export function SearchDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const [q, setQ] = useState("")
  const navigate = useNavigate()
  const watch = useRead("watchlist")
  const portfolio = useRead("portfolio")
  useEffect(() => {
    /** ⌘K or Ctrl+K opens and closes the search. */
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault()
        onOpenChange(!open)
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [open, onOpenChange])
  const rows = useMemo(() => {
    const held = new Set((portfolio.data?.positions ?? []).map((p) => (p.symbol ?? p.ticker ?? "").toUpperCase()).filter(Boolean))
    const all = new Map<string, string>()
    held.forEach((s) => all.set(s, "Held"))
    ;(watch.data ?? []).forEach((w) => { if (!all.has(w.ticker.toUpperCase())) all.set(w.ticker.toUpperCase(), w.note ? `Watchlist · ${w.note}` : "Watchlist") })
    const needle = q.trim().toUpperCase()
    const list = [...all.entries()].filter(([s]) => !needle || s.includes(needle))
    if (needle && !all.has(needle) && /^[A-Z0-9.]{1,12}$/.test(needle)) list.push([needle, "Open this symbol"])
    return list.slice(0, 30)
  }, [q, watch.data, portfolio.data])
  /** Closes the search and opens the instrument. */
  const go = (s: string) => {
    onOpenChange(false)
    setQ("")
    navigate(instrumentPath(s))
  }
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="gap-3 sm:max-w-lg">
        <DialogHeader><DialogTitle>Search instruments</DialogTitle><DialogDescription>Held and watched instruments, or any symbol.</DialogDescription></DialogHeader>
        <InputGroup>
          <InputGroupAddon><SearchIcon /></InputGroupAddon>
          <InputGroupInput autoFocus value={q} placeholder="Symbol, e.g. NVDA" onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && rows[0]) go(rows[0][0]) }} />
        </InputGroup>
        <MissingReads reads={{ positions: portfolio, watchlist: watch }} />
        <ScrollArea className="max-h-80">
          {rows.length === 0 && !readFailed(portfolio) && !readFailed(watch) && <p className="py-6 text-center text-sm text-muted-foreground">Nothing matches.</p>}
          {rows.map(([s, d]) => (
            <Item key={s} size="sm" render={<button type="button" onClick={() => go(s)} />} className="w-full text-left hover:bg-muted">
              <ItemContent><ItemTitle>{s}</ItemTitle><ItemDescription>{d}</ItemDescription></ItemContent>
            </Item>
          ))}
        </ScrollArea>
      </DialogContent>
    </Dialog>
  )
}
