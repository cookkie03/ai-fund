/** The read tools of the Bridge: everything the cockpit can read, in compact form. */
import { z } from "zod";
import type { ToolSpec } from "../agents/types.ts";
import { bridgeAccountReads } from "./account-tools.ts";
import { briefing } from "../runtime/reads/briefing.ts";
import { agents, chat, inbox, toolCalls, usage } from "../runtime/reads/office.ts";
import { annotations, dossier, proposals, watchlist } from "../runtime/reads/tickers.ts";
import { toolContext, type ToolContext } from "../tools/context.ts";
import { technicalAnalystTools } from "../tools/technical-analyst.ts";
import { defineTool } from "../tools/tool.ts";
import type { BridgeContext } from "./context.ts";

/** A tool argument that may be left out, described for the model. */
const optionalText = (description: string) => z.string().nullable().default(null).describe(description);
const limit = z.int().min(1).max(200).default(50);
const ticker = z.string().describe("Ticker symbol");
const nothing = z.object({});

/** Reads of the office: research, agents, usage, inbox, events and briefing. */
function officeReads(context: BridgeContext, writeSummary: (since: string) => Promise<void>): ToolSpec[] {
  return [
    defineTool({
      name: "read_dossier",
      description: "Read senior colleague research dossier and notes for a specific ticker.",
      input: z.object({ ticker: z.string().describe("Ticker symbol to read state for (e.g. AAPL)") }),
      execute: (args) => {
        const symbol = args.ticker.toUpperCase().trim();
        return dossier(context, { ticker: symbol }) ?? { ticker: symbol, status: "no_dossier_found" };
      },
    }),
    defineTool({
      name: "read_proposals",
      description: "Read proposals submitted by ticker desks with optional status and ticker filter.",
      input: z.object({
        status: z.string().nullable().default("pending"),
        ticker: z.string().nullable().default(null),
        limit: z.int().min(1).max(500).default(50),
      }),
      execute: (args) => proposals(context, args),
    }),
    defineTool({
      name: "read_agents",
      description: "Read list of office agents, their status (working, waiting, idle), current tasks and daily costs.",
      input: nothing,
      execute: () => agents(context),
    }),
    defineTool({
      name: "read_agent_chat",
      description: "Read paginated message history from any specialist agent's chat topic.",
      input: z.object({ agent: z.string().describe("Agent name"), topic: z.string().describe("Chat topic"), limit }),
      execute: (args) =>
        chat(context, { agent: args.agent.trim(), topic: args.topic.trim(), limit: args.limit }).map((message) => ({
          id: message.id,
          author: message.author,
          kind: message.kind,
          text: Array.from(String(message.text)).slice(0, 500).join(""),
          ts: message.ts,
        })),
    }),
    defineTool({
      name: "read_tool_calls",
      description: "Read recent tool invocations and outcomes by agent or cycle.",
      input: z.object({
        agent: optionalText("Filter by agent"),
        cycle_id: z.int().nullable().default(null).describe("Filter by cycle ID"),
        limit,
      }),
      execute: (args) => toolCalls(context, { agent: args.agent, cycle: args.cycle_id, limit: args.limit }),
    }),
    defineTool({
      name: "read_usage",
      description: "Read LLM call token usage, costs and call counts per agent.",
      input: z.object({
        agent: optionalText("Filter by agent"),
        from_ts: optionalText("Start UTC ISO timestamp"),
        to_ts: optionalText("End UTC ISO timestamp"),
      }),
      execute: (args) => usage(context, { agent: args.agent, from: args.from_ts, to: args.to_ts }),
    }),
    defineTool({
      name: "read_watchlist",
      description: "Read the current active watchlist tickers, authors, notes and addition timestamps.",
      input: nothing,
      execute: () => watchlist(context),
    }),
    defineTool({
      name: "read_annotations",
      description: "Read chart annotations and drawings for a ticker.",
      input: z.object({ ticker, include_struck: z.boolean().default(false) }),
      execute: (args) =>
        annotations(context, { ticker: args.ticker.toUpperCase().trim(), include_struck: args.include_struck }),
    }),
    defineTool({
      name: "read_inbox",
      description: "Read inbox alerts, notifications, and persistent system errors.",
      input: nothing,
      execute: () => inbox(context, { unread_only: false, limit: 50 }),
    }),
    defineTool({
      name: "read_events",
      description: "Read recent SSE events log (audit trail) across the office.",
      input: z.object({ limit, since_id: z.int().nullable().default(null) }),
      execute: (args) =>
        context.events.since(args.since_id ?? 0, args.limit)
          .map(({ id, type, subject, actor, ts, payload }) => ({ id, type, subject, actor, ts, payload })),
    }),
    defineTool({
      name: "read_briefing",
      description: "Read the home briefing summary and key office updates since a timestamp.",
      input: z.object({ since: optionalText("UTC ISO timestamp since when to fetch briefing items") }),
      execute: async (args) => {
        await writeSummary(briefing(context, args).since);
        return briefing(context, args);
      },
    }),
  ];
}

/** Bars and indicators of a ticker. */
function marketReads(context: BridgeContext): ToolSpec[] {
  const barTimeframe = context.settings().market.bar_timeframe;
  // The indicators tool reads only the market data and the bar size.
  const tools = toolContext({
    db: context.db, marketData: context.marketData, broker: context.broker as ToolContext["broker"], barTimeframe,
  });
  return [
    defineTool({
      name: "read_prices_ohlcv",
      description: "Read recent OHLCV market price bars for a ticker.",
      input: z.object({
        ticker,
        interval: z.enum(["1m", "5m", "15m", "30m", "1h", "1d", "1w"]).nullable().default(null)
          .describe("Bar interval; one of: 1m, 5m, 15m, 30m, 1h, 1d, 1w (defaults to configured timeframe)"),
        limit: z.int().min(1).max(500).default(100).describe("Number of bars"),
      }),
      execute: (args) =>
        context.marketData.ohlcv(args.ticker.toUpperCase().trim(), args.interval ?? barTimeframe, args.limit),
    }),
    {
      ...technicalAnalystTools(tools).find((tool) => tool.name === "indicators")!,
      name: "read_indicators",
      description: "Calculate technical indicators (SMA, EMA, RSI, ATR) for a ticker.",
    },
  ];
}

/** Every read tool; `writeSummary` writes the briefing summary when it is missing. */
export function bridgeReadTools(context: BridgeContext, writeSummary: (since: string) => Promise<void>): ToolSpec[] {
  return [...bridgeAccountReads(context), ...officeReads(context, writeSummary), ...marketReads(context)];
}
