import type { LiveTurn } from "@/features/bridge/types"

/** The running turn of a conversation: the live `bridge.status` event wins over the read's `status`. */
export function turnOfConversation(id: number | null, live: Record<number, LiveTurn>, readStatus: "idle" | "thinking" | undefined): LiveTurn | null {
  if (id === null) return null
  const l = live[id]
  if (l) return l.status === "idle" ? null : l
  return readStatus === "thinking" ? { status: "thinking", tool: null, at: 0 } : null
}
