/** Layout choices of this browser. */
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react"

const KEY = "aifund.ui"
const LIMITS = { min: 320, max: 560, initial: 384 }

type Stored = { assistantOpen: boolean; assistantWidth: number }

type UiState = Stored & {
  setAssistantOpen: (open: boolean) => void
  toggleAssistant: () => void
  setAssistantWidth: (px: number) => void
  limits: typeof LIMITS
}

const Ctx = createContext<UiState | null>(null)

/** The saved choices, or the defaults. */
function load(): Stored {
  try {
    const raw = localStorage.getItem(KEY)
    if (raw) {
      const v = JSON.parse(raw) as Partial<Stored>
      return { assistantOpen: !!v.assistantOpen, assistantWidth: clamp(Number(v.assistantWidth) || LIMITS.initial) }
    }
  } catch {
    /* storage unavailable: defaults for this visit */
  }
  // Closed the first time (DECISIONS §14 A3).
  return { assistantOpen: false, assistantWidth: LIMITS.initial }
}

/** The width kept within its limits. */
const clamp = (px: number) => Math.round(Math.min(LIMITS.max, Math.max(LIMITS.min, px)))

/** Layout preferences of the shell: the Assistant panel's state and width, remembered per browser. */
export function UiStateProvider({ children }: { children: ReactNode }) {
  const [s, setS] = useState<Stored>(load)
  useEffect(() => {
    try {
      localStorage.setItem(KEY, JSON.stringify(s))
    } catch {
      /* storage unavailable */
    }
  }, [s])
  /** Opens or closes the panel. */
  const setAssistantOpen = useCallback((open: boolean) => setS((x) => ({ ...x, assistantOpen: open })), [])
  /** Flips the panel. */
  const toggleAssistant = useCallback(() => setS((x) => ({ ...x, assistantOpen: !x.assistantOpen })), [])
  /** Resizes the panel within its limits. */
  const setAssistantWidth = useCallback((px: number) => setS((x) => ({ ...x, assistantWidth: clamp(px) })), [])
  // ⌘J / Ctrl+J toggles the Assistant panel (A3).
  useEffect(() => {
    /** Handles the shortcut. */
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.code === "KeyJ") {
        e.preventDefault()
        toggleAssistant()
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [toggleAssistant])
  const value = useMemo(() => ({ ...s, setAssistantOpen, toggleAssistant, setAssistantWidth, limits: LIMITS }), [s, setAssistantOpen, toggleAssistant, setAssistantWidth])
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>
}

/** The layout choices; only inside `UiStateProvider`. */
export function useUi(): UiState {
  const v = useContext(Ctx)
  if (!v) throw new Error("useUi outside UiStateProvider")
  return v
}
