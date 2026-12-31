import * as React from "react"
import { GripVerticalIcon } from "lucide-react"
import { Button } from "@/ds/ui/button"
import { cn } from "cn"

export type Tile = { id: string; span?: 1 | 2; node: React.ReactNode }

/** The order of the boxes saved in this browser, if any. */
function loadOrder(key: string): string[] | null {
  try {
    const raw = localStorage.getItem(key)
    return raw ? (JSON.parse(raw) as string[]) : null
  } catch {
    return null
  }
}

/**
 * A mosaic of boxes, one question each (DECISIONS §12 O3, O11): press and drag a box to reorder; the order is saved
 * per user (browser), with Reset layout.
 */
export function Mosaic({ tiles, storageKey, columns = 2 }: { tiles: Tile[]; storageKey: string; columns?: 1 | 2 }) {
  const [order, setOrder] = React.useState<string[] | null>(() => loadOrder(storageKey))
  const drag = React.useRef<string | null>(null)
  const [over, setOver] = React.useState<string | null>(null)
  const ids = tiles.map((t) => t.id)
  const sorted = [...tiles].sort((a, b) => {
    const o = order ?? ids
    const ia = o.indexOf(a.id), ib = o.indexOf(b.id)
    return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib)
  })
  /** Applies and remembers an order; null goes back to the default. */
  const save = (next: string[] | null) => {
    setOrder(next)
    try {
      if (next) localStorage.setItem(storageKey, JSON.stringify(next))
      else localStorage.removeItem(storageKey)
    } catch {
      /* storage unavailable: the order lasts for this visit */
    }
  }
  /** Moves the dragged box before the one it was dropped on. */
  const drop = (target: string) => {
    const from = drag.current
    drag.current = null
    setOver(null)
    if (!from || from === target) return
    const o = sorted.map((t) => t.id)
    o.splice(o.indexOf(from), 1)
    o.splice(o.indexOf(target), 0, from)
    save(o)
  }
  return (
    <div className="flex flex-col gap-2">
      <span className="flex items-center gap-1.5 text-xs text-muted-foreground"><GripVerticalIcon className="size-3.5" />Press and drag a box to reorder · your layout is saved{order && <Button variant="ghost" size="xs" onClick={() => save(null)}>Reset layout</Button>}</span>
      <div className={cn("grid items-start gap-4", columns === 2 && "md:grid-cols-2")}>
        {sorted.map((t) => (
          <div
            key={t.id}
            draggable
            onDragStart={(e) => { drag.current = t.id; e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", t.id) }}
            onDragOver={(e) => { e.preventDefault(); setOver(t.id) }}
            onDragLeave={() => setOver((o) => (o === t.id ? null : o))}
            onDrop={(e) => { e.preventDefault(); drop(t.id) }}
            className={cn("cursor-grab rounded-xl transition-shadow active:cursor-grabbing", t.span === 2 && columns === 2 && "md:col-span-2", over === t.id && drag.current !== t.id && "ring-2 ring-ring")}
          >
            {t.node}
          </div>
        ))}
      </div>
    </div>
  )
}
