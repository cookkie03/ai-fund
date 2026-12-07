import type { Sourced } from "@/features/office/types"

type ReadLike<T> = { state: "ok"; data: T } | { state: "unavailable"; endpoint: string } | { state: "missing" }

/** Data of a Runtime read, or null when the endpoint is missing or not exposed yet. */
export function okData<T>(r: ReadLike<T> | undefined | null): T | null {
  return r && r.state === "ok" ? r.data : null
}

/** Data of a Sourced read (runtime or derived), or null when unavailable. */
export function sourced<T>(r: Sourced<T> | undefined | null): T | null {
  return r && r.source !== "unavailable" ? r.data : null
}

/** Why a read has no data, for an honest empty state. */
export function unavailableNote(r: Sourced<unknown> | ReadLike<unknown> | undefined | null): string | null {
  if (!r) return null
  if ("source" in r) return r.source === "unavailable" ? r.note : r.source === "derived" ? r.note : null
  return r.state === "unavailable" ? `The Runtime does not expose ${r.endpoint} yet.` : null
}
