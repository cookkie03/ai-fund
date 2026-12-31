/** Settings → Agents: model, endpoint, effort, budget and prompt of each agent. */
import { useState } from "react"
import { useSearchParams } from "react-router-dom"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/ds/ui/tabs"
import { AgentAvatar, resolveActor } from "@/ds/identity/agent-avatar"
import { MissingReads } from "@/app/data/not-loaded"
import { useDraft } from "@/app/settings/draft"
import { PromptPanel } from "@/app/settings/prompt"
import { SectionSettings } from "@/app/settings/setting-row"
import { useRead } from "@/lib/runtime/hooks"
import { cn } from "cn"

/** Not an agent: the text with which an instrument desk judges its closed trades. It has no model of its own. */
const TRADE_REVIEW = "trade_review"

/** The budgets shared by all agents, then the model and the prompt of each one. */
export function AgentsSection() {
  const { settings } = useDraft()
  const configsQ = useRead("agent_configs")
  const configs = configsQ.data ?? []
  const fromKeys = [...new Set((settings?.sections ?? []).flatMap((s) => s.items).filter((i) => i.key.startsWith("agents.")).map((i) => i.key.split(".")[1]))]
  const agents = [...(configs.length ? configs.map((c) => c.agent) : fromKeys), TRADE_REVIEW]
  const [params] = useSearchParams()
  const [sel, setSel] = useState<string | null>(params.get("agent"))
  const agent = (sel && agents.includes(sel) ? sel : null) ?? agents[0] ?? null
  const cfg = configs.find((c) => c.agent === agent) ?? null
  /** The name shown for an agent. */
  const name = (a: string) => (a === "ticker_agent" ? "Instrument desks" : a === TRADE_REVIEW ? "Trade review" : resolveActor(a).name)
  return (
    <div className="flex flex-col gap-6">
      <MissingReads reads={{ agents: configsQ }} />
      <SectionSettings section="agents" filter={(i) => !i.key.startsWith("agents.")} />
      <div className="grid items-start gap-4 lg:grid-cols-[13rem_minmax(0,1fr)]">
        <div className="flex gap-1 overflow-x-auto lg:flex-col">
          {agents.map((a) => (
            <button key={a} type="button" onClick={() => setSel(a)} className={cn("flex shrink-0 items-center gap-2 rounded-lg px-3 py-2 text-left text-sm hover:bg-muted", a === agent && "bg-muted font-medium")}>
              <AgentAvatar actor={a === "ticker_agent" ? "ticker:ALL" : a} size="sm" /><span className="truncate">{name(a)}</span>
            </button>
          ))}
        </div>
        {agent && (
          <Tabs defaultValue={agent === TRADE_REVIEW ? "prompt" : "model"} key={agent}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <TabsList>{agent !== TRADE_REVIEW && <TabsTrigger value="model">Model</TabsTrigger>}<TabsTrigger value="prompt">Prompt</TabsTrigger></TabsList>
              {cfg?.today_cost != null && <span className="text-xs text-muted-foreground tabular-nums">Today ${cfg.today_cost.toFixed(2)}{cfg.daily_budget_usd ? ` of $${cfg.daily_budget_usd.toFixed(2)}` : ""}</span>}
            </div>
            <TabsContent value="model" className="mt-4"><SectionSettings section="agents" filter={(i) => i.key.startsWith(`agents.${agent}.`)} untitled /></TabsContent>
            <TabsContent value="prompt" className="mt-4"><PromptPanel agent={agent} /></TabsContent>
          </Tabs>
        )}
      </div>
    </div>
  )
}
