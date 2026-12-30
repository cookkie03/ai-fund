/** The tools of each role: what an agent can read and do. */
import type { ToolSpec } from "../agents/types.ts";
import { analystTools } from "./analysts.ts";
import { normalizeRole } from "./context.ts";
import type { Caller, ToolContext } from "./context.ts";
import { fundamentalAnalystTools } from "./fundamental-analyst.ts";
import { marketAnalystTools } from "./market-analyst.ts";
import { messagingTools } from "./messaging.ts";
import { portfolioManagerTools } from "./portfolio-manager.ts";
import { riskAnalystTools } from "./risk-analyst.ts";
import { sentimentAnalystTools } from "./sentiment-analyst.ts";
import { sharedReadTools } from "./shared-reads.ts";
import { technicalAnalystTools } from "./technical-analyst.ts";
import { tickerAgentTools } from "./ticker-agent.ts";
import { recorded } from "./tool.ts";
import { tradeHistoryTools } from "./trade-history.ts";
import { watchlistTools } from "./watchlist.ts";

type ToolGroup = (context: ToolContext, caller: Caller) => ToolSpec[];

/** The tools of one role besides the reads, watchlist and messages; an analyst also gets `analystTools`. */
const ROLE_TOOLS: Record<string, ToolGroup[]> = {
  ticker_agent: [tradeHistoryTools, tickerAgentTools],
  pm: [tradeHistoryTools, portfolioManagerTools],
  market_analyst: [analystTools, marketAnalystTools],
  sentiment_analyst: [analystTools, sentimentAnalystTools],
  technical_analyst: [analystTools, technicalAnalystTools],
  fundamental_analyst: [analystTools, fundamentalAnalystTools],
  risk_analyst: [analystTools, riskAnalystTools],
};

/** The tools of an agent in one chat and cycle. A subagent only reads. */
export function toolsFor(
  context: ToolContext,
  agentName: string,
  where: { chatId?: number | null; cycleId?: number | null } = {},
): ToolSpec[] {
  const role = normalizeRole(context.db, agentName);
  const caller = { agentName, role, chatId: where.chatId ?? null, cycleId: where.cycleId ?? null };
  const everyone = role === "subagent" ? [] : [watchlistTools, messagingTools];
  return [sharedReadTools, ...everyone, ...(ROLE_TOOLS[role] ?? [])]
    .flatMap((group) => group(context, caller))
    .map((tool) => recorded(context, caller, tool));
}
