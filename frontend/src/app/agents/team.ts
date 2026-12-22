import { useMemo } from "react"
import { useAgentConfigs } from "@/features/settings/hooks"
import { useOfficeAgents, useUsage, type UsagePeriod } from "@/features/office/hooks"
import type { AgentConfig } from "@/features/settings/types"
import type { OfficeAgent, UsageRow } from "@/features/office/types"

/** The core seats shown as cards (AG3); every other core agent is a specialist the desks call. */
export const CORE = ["portfolio_manager", "risk_manager", "market_analyst", "bridge"] as const
const RISK = ["risk_manager", "risk_analyst"]

export type Member = {
  name: string
  kind: "core" | "specialist" | "desk"
  ticker: string | null
  role: string | null
  model: string | null
  status: OfficeAgent["status"]
  now: string | null
  lastActivity: string | null
  usage: UsageRow | null
  budget: number | null
  config: AgentConfig | null
}

export const DAYS: Record<UsagePeriod, number> = { today: 1, "7d": 7, "30d": 30 }

/** One list of every agent, joined from the three reads that describe them (agents, agent_configs, usage). */
export function useTeam(period: UsagePeriod) {
  const agentsQ = useOfficeAgents()
  const configsQ = useAgentConfigs()
  const usageQ = useUsage(null, period)
  const members = useMemo<Member[]>(() => {
    const agents = agentsQ.data && agentsQ.data.source !== "unavailable" ? agentsQ.data.data : []
    const configs = configsQ.data && configsQ.data.source !== "unavailable" ? configsQ.data.data : []
    const usage = usageQ.data && usageQ.data.source !== "unavailable" ? usageQ.data.data : []
    const names = new Set<string>([...configs.map((c) => c.agent), ...agents.map((a) => a.name)])
    return [...names].map((name) => {
      const a = agents.find((x) => x.name === name) ?? null
      const c = configs.find((x) => x.agent === name) ?? null
      const desk = a?.kind === "ticker" || name.startsWith("ticker:")
      const u = usage.find((x) => x.agent === name) ?? null
      return {
        name,
        kind: desk ? "desk" : (CORE as readonly string[]).includes(name) || RISK.includes(name) ? "core" : "specialist",
        ticker: a?.ticker ?? (desk ? name.slice(7).toUpperCase() : null),
        role: c?.role ?? a?.role ?? null,
        model: c?.model ?? a?.model ?? null,
        status: a?.status ?? null,
        now: a?.current?.label ?? null,
        lastActivity: a?.last_activity_ts ?? null,
        usage: u ?? (period === "today" && a?.today ? { agent: name, ...a.today } : null),
        budget: c?.daily_budget_usd ?? null,
        config: c,
      }
    })
  }, [agentsQ.data, configsQ.data, usageQ.data, period])
  const notes = [agentsQ.data, configsQ.data, usageQ.data].flatMap((d) => (d && d.source !== "runtime" ? [d.note] : []))
  return { reads: { agents: agentsQ, "agent settings": configsQ, costs: usageQ }, agentsKnown: agentsQ.data !== undefined && agentsQ.data.source !== "unavailable", members, loading: agentsQ.isPending || configsQ.isPending, usageLoading: usageQ.isPending, usageAvailable: !!usageQ.data && usageQ.data.source !== "unavailable", notes }
}
