/** The tools of the Market Analyst: macro data, sector views and its own scheduled tasks. */
import { z } from "zod";
import type { ToolSpec } from "../agents/types.ts";
import { toIso } from "../clock.ts";
import { clampScheduleDate } from "../scheduling/tasks.ts";
import { enqueueScheduledTask } from "../storage/office/cycles.ts";
import { queryNews } from "../storage/office/news.ts";
import { setTickerState } from "../storage/office/tickers.ts";
import { nowIso, parseWhen, tickerState } from "./context.ts";
import type { Caller, ToolContext } from "./context.ts";
import { readNews } from "./shared-reads.ts";
import { defineTool } from "./tool.ts";

/** A tool parameter for how many results to give, from 1 to 100. */
const limit = (fallback: number, text: string) => z.int().min(1).max(100).default(fallback).describe(text);

/** The Market Analyst's own tools. */
export function marketAnalystTools(context: ToolContext, caller: Caller): ToolSpec[] {
  const { db, marketData } = context;
  return [
    defineTool({
      name: "macro",
      description: "Fetch macroeconomic time series data.",
      input: z.object({ series_id: z.string().describe("Macro series identifier (e.g. CPI, GDP, UNRATE)") }),
      execute: ({ series_id }) => marketData.macro(series_id.trim()),
    }),
    defineTool({
      name: "news_by_theme",
      description: "Fetch news articles by macro or sector theme.",
      input: z.object({
        theme: z.string().describe("Topic or theme name (e.g. technology, semiconductors, energy)"),
        limit: limit(10, "Maximum number of items"),
      }),
      execute: ({ theme, limit }) => {
        const items = queryNews(db, { theme, limit });
        // A vendor error reaches the agent as a tool error: an empty list would read as "no news".
        if (items.length === 0) return marketData.news({ theme: theme.trim(), limit });
        return readNews(context, caller, items);
      },
    }),
    defineTool({
      name: "econ_calendar",
      description: "Fetch upcoming economic calendar events.",
      input: z.object({ limit: limit(20, "Maximum number of events") }),
      execute: ({ limit }) => marketData.econCalendar(limit),
    }),
    defineTool({
      name: "sector_perf",
      description: "Fetch sector performance figures.",
      input: z.object({}),
      execute: () => marketData.sectorPerf(),
    }),
    defineTool({
      name: "set_sector_view",
      description: "Update the market outlook for a sector so cycles on tickers in that sector receive it (US 77).",
      input: z.object({
        sector: z.string().describe("Sector name (e.g. Technology, Healthcare)"),
        view: z.string().describe("Market and sector outlook analysis text"),
      }),
      execute: (args) => {
        const sector = args.sector.trim();
        const view = args.view.trim();
        const now = nowIso(context);
        return db.transaction(() => {
          db.run(
            "INSERT INTO sector_performance (sector, ts, perf_json, source, fetched_at) " +
              "VALUES (?, ?, ?, 'market_analyst', ?) ON CONFLICT(sector, ts, source) DO UPDATE SET " +
              "perf_json = excluded.perf_json, fetched_at = excluded.fetched_at",
            sector, now.slice(0, 10), view, now,
          );
          const tickers = db.all<{ symbol: string }>("SELECT symbol FROM securities WHERE UPPER(sector) = UPPER(?)", sector)
            .map((row) => row.symbol.toUpperCase());
          for (const ticker of tickers) {
            const state = { ...tickerState(db, ticker), sector_view: view };
            setTickerState(db, { ticker, state, updatedTs: now });
          }
          return { status: "updated", sector, view, securities_updated: tickers.length, tickers };
        });
      },
    }),
    defineTool({
      name: "schedule_task",
      description: "Schedule a future task for Market Analyst with date clamped by trading calendar.",
      input: z.object({
        chat: z.string().describe("Chat topic or ticker for the scheduled task"),
        when: z.string().describe("Target UTC datetime in ISO 8601 format"),
        reason: z.string().describe("Reason for scheduling this task"),
      }),
      execute: (args) => {
        const requested = parseWhen(args.when);
        if (!requested) throw new Error(`Invalid ISO datetime format for 'when': ${args.when}`);
        const when = toIso(clampScheduleDate(
          requested.date, context.clock(), context.minTradingDays, context.maxTradingDays, context.calendar,
        ));
        const chat = args.chat.trim();
        const reason = args.reason.trim();
        const id = enqueueScheduledTask(db, { agent: caller.agentName, chat, whenTs: when, source: "agent", reason });
        return { status: "scheduled", task_id: id, chat, when, reason };
      },
    }),
  ];
}
