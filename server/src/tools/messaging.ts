/** The messaging tool: agents talking to each other and to ticker agents. */
import { z } from "zod";
import type { ToolSpec } from "../agents/types.ts";
import { appendMessage, getOrCreateChat } from "../storage/office/agents.ts";
import { countCycleMessage, normalizeRole, nowIso } from "./context.ts";
import type { Caller, ToolContext } from "./context.ts";
import { defineTool } from "./tool.ts";

/** The agents a message can be sent to, besides ticker agents. */
const MESSAGEABLE_AGENTS = [
  "portfolio_manager",
  "sentiment_analyst",
  "technical_analyst",
  "fundamental_analyst",
  "risk_analyst",
  "market_analyst",
];

/** The messaging tool of every agent except subagents. */
export function messagingTools(context: ToolContext, caller: Caller): ToolSpec[] {
  const { db } = context;
  const { agentName, role, cycleId } = caller;
  return [
    defineTool({
      name: "send_message",
      description:
        "Send a message to another agent. If sent to market_analyst on a ticker, delivers into the sector chat.",
      input: z.object({
        to_agent: z.string().describe(
          "Recipient agent name, one of: portfolio_manager, sentiment_analyst, " +
            "technical_analyst, fundamental_analyst, risk_analyst, market_analyst",
        ),
        ticker_or_theme: z.string().describe("Ticker symbol or macro/sector theme the message pertains to"),
        text: z.string().describe("Body of the message"),
      }),
      execute: ({ to_agent, ticker_or_theme, text }) => {
        const name = to_agent.trim();
        const targetRole = normalizeRole(db, name);
        let target = targetRole === "pm" ? "portfolio_manager" : targetRole;
        if (name.startsWith("ticker:")) {
          if (name !== `ticker:${ticker_or_theme.toUpperCase().trim()}`) {
            throw new Error("Ticker recipient must match the chat topic");
          }
          target = name;
        } else if (!MESSAGEABLE_AGENTS.includes(target)) {
          throw new Error(`unknown recipient '${to_agent}'. Valid: ${MESSAGEABLE_AGENTS.join(", ")}`);
        }

        let topic = ticker_or_theme.trim();
        if (role === "ticker_agent" && agentName !== `ticker:${topic.toUpperCase()}`) {
          throw new Error("Ticker agent cannot message another ticker");
        }
        // A question to the Market Analyst about a ticker goes into the chat of its sector.
        if (targetRole === "market_analyst") {
          const row = db.get<{ sector: string | null }>(
            "SELECT sector FROM securities WHERE UPPER(symbol) = UPPER(?)", topic,
          );
          if (row?.sector) topic = row.sector;
        }

        return db.transaction(() => {
          const chatId = getOrCreateChat(db, target, topic);
          const messageId = appendMessage(db, { chatId, author: agentName, text, cycleId, ts: nowIso(context) });
          countCycleMessage(db, cycleId);
          return { status: "delivered", to_agent: target, chat_id: chatId, topic, message_id: messageId };
        });
      },
    }),
  ];
}
