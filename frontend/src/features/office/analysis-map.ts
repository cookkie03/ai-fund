import { useQuery } from "@tanstack/react-query"
import { arr, guarded, num, obj, str, type ContractRead, type Row } from "@/lib/runtime/contract-read"
import type { RuntimeClient } from "@/lib/runtime/client"
import { useRuntime } from "@/lib/runtime/provider"

/** Messages stored from one agent to another during one analysis. */
export type AnalysisLink = { from: string; to: string; messages: number }

/** `GET /v1/read/analysis_map?id=`: one analysis, only from stored rows. */
export type AnalysisMapRead = {
  id: number
  ticker: string
  status: string
  outcome: string | null
  opened_ts: string
  closed_ts: string | null
  links: AnalysisLink[]
  tools: { agent: string; tool: string; calls: number; errors: number }[]
  proposal: { id: number; agent: string; status: string; direction: string; reason: string | null; decided_by: string | null; decision_reason: string | null } | null
  order: { id: number; side: string; status: string; approval_status: string } | null
  stopped_because: string | null
}

function fetchAnalysisMap(client: RuntimeClient, id: number): Promise<ContractRead<AnalysisMapRead>> {
  return guarded("analysis_map", async () => {
    const r = await client.read<Row | null>("analysis_map", { id })
    if (!r) return null
    const p = obj(r.proposal)
    const o = obj(r.order)
    return {
      id: num(r.id) ?? id,
      ticker: str(r.ticker) ?? "",
      status: str(r.status) ?? "",
      outcome: str(r.outcome),
      opened_ts: str(r.opened_ts) ?? "",
      closed_ts: str(r.closed_ts),
      links: arr(r.links).map((l) => ({ from: str(l.from) ?? "", to: str(l.to) ?? "", messages: num(l.messages) ?? 0 })),
      tools: arr(r.tools).map((t) => ({ agent: str(t.agent) ?? "", tool: str(t.tool) ?? "", calls: num(t.calls) ?? 0, errors: num(t.errors) ?? 0 })),
      proposal: p && { id: num(p.id) ?? 0, agent: str(p.agent) ?? "", status: str(p.status) ?? "", direction: str(p.direction) ?? "", reason: str(p.reason), decided_by: str(p.decided_by), decision_reason: str(p.decision_reason) },
      order: o && { id: num(o.id) ?? 0, side: str(o.side) ?? "", status: str(o.status) ?? "", approval_status: str(o.approval_status) ?? "" },
      stopped_because: str(r.stopped_because),
    }
  })
}

/** The map of one analysis. Live events refresh it while the analysis runs (provider.tsx). */
export function useAnalysisMap(id: number | null) {
  const { client, target } = useRuntime()
  return useQuery({ queryKey: ["analysis_map", target.id, id], queryFn: () => fetchAnalysisMap(client, id!), enabled: id !== null })
}
