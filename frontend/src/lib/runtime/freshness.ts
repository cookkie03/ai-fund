/** Which data each event of the program makes old. */
import type { ReadName } from "./client"

const PORTFOLIO: ReadName[] = [
  "portfolio", "portfolio_summary", "positions", "allocation", "equity_history", "performance", "attribution",
  "risk_limits",
]
const CHAT: ReadName[] = ["cycles", "cycle", "chat", "chat_topics", "agents", "ticker_state", "analysis_map"]
const BRIDGE: ReadName[] = ["bridge_conversations", "bridge_conversation", "bridge_actions"]

/** Event names that start with the text on the left. Every matching line counts. */
const STALE: [string, ReadName[]][] = [
  ["order.", ["orders", "broker_orders", "inbox", "trades", "timeline", "analysis_map"]],
  ["trade.", ["trades", "orders", "closed_trades", "trade_reviews", "timeline", ...PORTFOLIO]],
  ["portfolio.", PORTFOLIO],
  ["position.", ["trades", ...PORTFOLIO]],
  ["risk_limits.", ["risk_limits", "risk_limits_history", "risk_gate_rules", "inbox"]],
  ["annotation.", ["annotations"]],
  ["watchlist.", ["watchlist", "watchlist_activity", "timeline"]],
  ["halt.", ["health", "orders", "portfolio_summary", "timeline"]],
  ["inbox.", ["inbox"]],
  ["message.", CHAT],
  ["chat.", CHAT],
  ["cycle.", [...CHAT, "timeline"]],
  ["task.", ["agents", "scheduled_tasks", "timeline"]],
  ["tool.", ["tool_calls", "agents", "usage", "analysis_map"]],
  ["agent.", ["agents", "usage"]],
  ["dossier.", ["dossier", "dossiers", "dossier_history"]],
  ["proposal.", ["proposals", "dossier", "dossiers", "dossier_history", "agents", "timeline", "analysis_map"]],
  ["data.", ["bars", "indicators", "extractors"]],
  ["settings.", ["settings", "agent_configs", "runtime_health", "timeline"]],
  ["prompt.", ["prompt", "prompt_history", "agent_configs"]],
  ["health.", ["runtime_health", "backups"]],
  ["job.", ["runtime_health"]],
  ["runtime.", ["health", "runtime_health", "timeline"]],
  ["bridge.", BRIDGE],
  ["briefing.", ["briefing"]],
  ["news.", ["news", "news_item", "news_sources"]],
]

/** The reads to repeat after an event, for example `staleReads("order.approved")`. */
export function staleReads(eventType: string): ReadName[] {
  return STALE.flatMap(([start, reads]) => (eventType.startsWith(start) ? reads : []))
}
