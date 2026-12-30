import * as React from "react"
import { useDefaultLayout } from "react-resizable-panels"
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@/ds/ui/resizable"
import { cn } from "cn"

/** Panel sizes are a convenience of this browser: without storage every block opens at its default size. */
const storage = {
  /** The saved sizes, or null when storage cannot be read. */
  getItem: (key: string) => {
    try {
      return localStorage.getItem(key)
    } catch {
      return null
    }
  },
  /** Saves the sizes; does nothing when storage cannot be written. */
  setItem: (key: string, value: string) => {
    try {
      localStorage.setItem(key, value)
    } catch {
      /* storage unavailable */
    }
  },
}

/**
 * Without `size` the panel takes the space the others leave. `block` false: it only holds another group of blocks,
 * so it has no surface of its own.
 */
export type PanelSpec = { id: string; size?: string; min: string; block?: boolean; className?: string; content: React.ReactNode }

/**
 * The columns or docks of a page as inset blocks (DECISIONS Q20): rounded surfaces on the sidebar background, 8 px
 * apart, resizable and remembered. Cards inside a block stay cards; a block never holds another block.
 */
export function Panels({ id, orientation = "horizontal", panels }: { id: string; orientation?: "horizontal" | "vertical"; panels: PanelSpec[] }) {
  const ids = panels.map((p) => p.id)
  const layout = useDefaultLayout({ id: `aifund.panels.${id}`, panelIds: ids, storage })
  return (
    <ResizablePanelGroup data-slot="panels" orientation={orientation} {...layout}>
      {panels.map((p, i) => (
        <React.Fragment key={p.id}>
          {i > 0 && <ResizableHandle className="w-2 rounded-full bg-transparent hover:bg-sidebar-border aria-[orientation=horizontal]:h-2" />}
          <ResizablePanel id={p.id} defaultSize={p.size} minSize={p.min}>
            {p.block === false ? p.content : <div className={cn("h-full overflow-hidden rounded-xl bg-background shadow-sm", p.className)}>{p.content}</div>}
          </ResizablePanel>
        </React.Fragment>
      ))}
    </ResizablePanelGroup>
  )
}
