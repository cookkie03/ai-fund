import { useSyncExternalStore } from "react"

/** True while the window is at least `px` wide. Example: `useMinWidth(1280)`. */
export function useMinWidth(px: number): boolean {
  const query = `(min-width: ${px}px)`
  /** Tells React when the window crosses that width. */
  const subscribe = (onChange: () => void) => {
    const list = window.matchMedia(query)
    list.addEventListener("change", onChange)
    return () => list.removeEventListener("change", onChange)
  }
  return useSyncExternalStore(subscribe, () => window.matchMedia(query).matches)
}
