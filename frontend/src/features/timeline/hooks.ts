import { useQuery } from "@tanstack/react-query"
import { useRuntime } from "@/lib/runtime/provider"
import { fetchTimeline } from "./api"

/** The operational timeline of the office, of one ticker or of one agent. Live events refresh it (provider.tsx). */
export function useTimeline(params: { ticker?: string; agent?: string } = {}) {
  const { client, target } = useRuntime()
  return useQuery({
    queryKey: ["timeline", target.id, params.ticker ?? null, params.agent ?? null],
    queryFn: () => fetchTimeline(client, params),
    refetchInterval: 60_000,
  })
}
