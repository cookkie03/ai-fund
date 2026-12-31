/** The agents as the Agents pages show them: what each does now, what it spent and its budget. */
import { useMemo } from "react"
import type { ReadAnswer } from "@/lib/runtime/client"
import { useRead } from "@/lib/runtime/hooks"

type Agent = ReadAnswer<"agents">[number]

/** The core seats shown as cards (AG3); every other core agent is a specialist the desks call. */
export const CORE = ["portfolio_manager", "risk_analyst", "market_analyst", "bridge"] as const

export type Member = {
  name: string
  kind: "core" | "specialist" | "desk"
  ticker: string | null
  role: string | null
  model: string | null
  status: Agent["status"] | null
  now: string | null
  lastActivity: string | null
  usage: ReadAnswer<"usage">[number] | null
  budget: number | null
}

export type UsagePeriod = "today" | "7d" | "30d"

export const PERIODS: UsagePeriod[] = ["today", "7d", "30d"]
export const PERIOD_LABEL: Record<UsagePeriod, string> = { today: "Today", "7d": "7D", "30d": "30D" }
export const DAYS: Record<UsagePeriod, number> = { today: 1, "7d": 7, "30d": 30 }

/** Midnight of the first day of the period, in the user's time zone. */
export function periodStart(period: UsagePeriod, now = new Date()): string {
  const start = new Date(now)
  start.setHours(0, 0, 0, 0)
  start.setDate(start.getDate() - (DAYS[period] - 1))
  return start.toISOString()
}

/** What an agent is doing, in words; null when it has no task. */
function taskText(task: Agent["current_task"] | undefined): string | null {
  if (!task) return null
  if (task.theme) return task.theme
  if (!task.cycle_id) return task.ticker ?? null
  return `Analysis #${task.cycle_id}${task.ticker ? ` on ${task.ticker}` : ""}`
}

/** One list of every agent, joined from the three reads that describe them (agents, agent_configs, usage). */
export function useTeam(period: UsagePeriod) {
  const agents = useRead("agents", undefined, { every: 30 })
  const configs = useRead("agent_configs")
  const usage = useRead("usage", { from: periodStart(period) })
  const members = useMemo<Member[]>(() => {
    // "ticker_agent" is the shared configuration of the desks, not an agent.
    const configured = (configs.data ?? []).map((c) => c.agent).filter((name) => name !== "ticker_agent")
    const names = new Set([...configured, ...(agents.data ?? []).map((a) => a.name)])
    return [...names].map((name) => {
      const agent = agents.data?.find((a) => a.name === name)
      const config = configs.data?.find((c) => c.agent === name)
      const desk = name.startsWith("ticker:")
      const spent = usage.data?.find((u) => u.agent === name)
      return {
        name,
        kind: desk ? "desk" : (CORE as readonly string[]).includes(name) ? "core" : "specialist",
        ticker: agent?.ticker ?? (desk ? name.slice(7).toUpperCase() : null),
        role: config?.role ?? agent?.role ?? null,
        model: config?.model ?? agent?.model ?? null,
        status: agent?.status ?? null,
        now: taskText(agent?.current_task),
        lastActivity: agent?.last_activity_ts ?? null,
        // No row in a usage that was read means the agent made no call; a failed read stays unknown.
        usage: spent ?? (usage.data ? { agent: name, tokens_in: 0, tokens_out: 0, cost: 0, calls: 0 } : null),
        budget: config?.daily_budget_usd ?? null,
      }
    })
  }, [agents.data, configs.data, usage.data])
  return {
    reads: { agents, "agent settings": configs, costs: usage },
    agentsKnown: agents.data !== undefined,
    members,
    loading: agents.isPending || configs.isPending,
    usageLoading: usage.isPending,
    usageAvailable: usage.data !== undefined,
  }
}
