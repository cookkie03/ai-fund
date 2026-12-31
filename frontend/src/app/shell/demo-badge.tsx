import { queryClient, useRuntime } from "@/lib/runtime/provider"
import { RotateCcw } from "lucide-react"

/**
 * Marks the static GitHub Pages build as a demo and offers a clean reset, so every visitor starts
 * from the same state. Renders nothing when the cockpit is connected to a real program.
 */
export function DemoBadge() {
  const { demo } = useRuntime()
  if (!demo) return null

  /** Forgets everything stored and reloads the page. */
  const reset = () => {
    queryClient.clear()
    try {
      localStorage.clear()
      sessionStorage.clear()
    } catch {
      /* storage unavailable */
    }
    window.location.reload()
  }

  return (
    <div className="pointer-events-none fixed bottom-20 left-3 z-50 flex items-center gap-2 rounded-full border bg-background/95 py-1.5 pl-3 pr-1.5 text-xs shadow-sm backdrop-blur md:bottom-3">
      <span className="size-2 rounded-full bg-amber-500" aria-hidden />
      <span className="font-medium">Demo</span>
      <span className="hidden text-muted-foreground sm:inline">synthetic data · no broker · no server</span>
      <button
        type="button"
        onClick={reset}
        className="pointer-events-auto flex items-center gap-1 rounded-full px-2 py-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        title="Clear local preferences and restore the demo's initial state"
      >
        <RotateCcw className="size-3.5" aria-hidden />
        Reset
      </button>
    </div>
  )
}
