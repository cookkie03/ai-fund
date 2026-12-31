/** The tools of a ticker agent: its thesis and its proposals, on its own ticker only. */
import { z } from "zod";
import type { ToolSpec } from "../agents/types.ts";
import { appendMessage, getOrCreateChat } from "../storage/office/agents.ts";
import { writeDossierSection } from "../storage/office/tickers.ts";
import { countCycleMessage, nowIso, tickerState } from "./context.ts";
import type { Caller, ToolContext } from "./context.ts";
import { defineTool } from "./tool.ts";

const proposalArgs = {
  ticker: z.string(),
  direction: z.enum(["buy", "sell", "hold"]),
  conviction: z.number().min(0).max(1),
};

/** Throws until the specialists this cycle needs have answered, or when the cycle has its proposal. */
function requireReadyCycle(context: ToolContext, agent: string, cycleId: number, direction: string): void {
  const { db } = context;
  const waiting = db.get<{ agent: string }>(
    "SELECT a.agent FROM chats a JOIN messages m ON m.chat_id = a.id " +
      "WHERE m.author = ? AND m.cycle_id = ? AND a.agent LIKE '%_analyst' " +
      "AND NOT EXISTS (SELECT 1 FROM messages r WHERE r.cycle_id = ? AND r.author = a.agent AND r.id > m.id) LIMIT 1",
    agent, cycleId, cycleId,
  );
  if (waiting) throw new Error(`Await specialist reply: ${waiting.agent}`);

  // A trade proposal needs the technical levels and the bear case from this cycle.
  if (direction !== "hold") {
    const replied = db.all<{ author: string }>(
      "SELECT DISTINCT author FROM messages WHERE cycle_id = ? AND author IN ('technical_analyst', 'risk_analyst')",
      cycleId,
    ).map((row) => row.author);
    const missing = ["risk_analyst", "technical_analyst"].filter((name) => !replied.includes(name));
    if (missing.length > 0) {
      throw new Error(
        "A buy/sell proposal requires the contributions of this cycle from " +
          `${missing.join(", ")}: write to them with send_message and ` +
          "propose after their reply (hold is always allowed).",
      );
    }
  }
  if (db.get("SELECT id FROM proposals WHERE cycle_id = ? AND status IN ('pending','accepted') LIMIT 1", cycleId)) {
    throw new Error("Cycle already has an open proposal");
  }
}

/** The thesis and proposal tools of a ticker agent. */
export function tickerAgentTools(context: ToolContext, { agentName, cycleId }: Caller): ToolSpec[] {
  const { db } = context;
  return [
    defineTool({
      name: "write_thesis",
      description: "Update your ticker thesis.",
      input: z.object({
        ...proposalArgs,
        pro: z.array(z.string()).default([]),
        contro: z.array(z.string()).default([]),
        time_horizon: z.string().nullable().default(null),
        catalysts: z.array(z.record(z.string(), z.unknown())).default([]),
        next_check_date: z.string().nullable().default(null),
      }),
      execute: ({ ticker, ...thesis }) => {
        const symbol = ticker.toUpperCase().trim();
        if (agentName !== `ticker:${symbol}`) throw new Error("Ticker agent can only write its own ticker");
        const ts = nowIso(context);
        const value = { ...thesis, author: agentName, ts };
        const version = writeDossierSection(db, { ticker: symbol, section: "thesis", value, author: agentName, ts });
        return { ticker: symbol, version };
      },
    }),
    defineTool({
      name: "submit_proposal",
      description: "Submit a proposal to the PM, without placing an order.",
      input: z.object({ ...proposalArgs, reason: z.string().min(1).max(10000) }),
      execute: ({ ticker, direction, conviction, reason }) => {
        const symbol = ticker.toUpperCase().trim();
        if (agentName !== `ticker:${symbol}`) throw new Error("Ticker agent can only propose for its own ticker");
        if (cycleId !== null) requireReadyCycle(context, agentName, cycleId, direction);
        const why = reason.trim();
        if (!why) throw new Error("Proposal reason is required");
        const now = nowIso(context);
        const id = db.transaction(() => {
          // A new proposal supersedes older ones still pending for this ticker.
          db.run(
            "UPDATE proposals SET status = 'deferred', decided_ts = ?, decided_by = 'superseded' " +
              "WHERE ticker = ? AND status = 'pending' AND (cycle_id IS NOT ? OR cycle_id IS NULL)",
            now, symbol, cycleId,
          );
          const id = db.run(
            "INSERT INTO proposals (ticker, agent, status, direction, conviction, submitted_ts, reason, cycle_id) " +
              "VALUES (?, ?, 'pending', ?, ?, ?, ?, ?)",
            symbol, agentName, direction, conviction, now, why, cycleId,
          ).id;
          /** Saves one section of the ticker's dossier. */
          const write = (section: string, value: unknown) =>
            writeDossierSection(db, { ticker: symbol, section, value, author: agentName, ts: now });
          write("status", "proposed");
          const coefficients = tickerState(db, symbol).coefficients ?? {};
          write("proposal", {
            id, status: "pending",
            k_entry: coefficients.k_entry ?? null,
            k_stop: coefficients.k_stop ?? null,
            k_tp: coefficients.k_tp ?? null,
            entry_price: null, stop_price: null, target_price: null,
            sizing_fraction: null, risk_reward: null, submitted_ts: now,
          });
          const chatId = getOrCreateChat(db, "portfolio_manager", symbol);
          const text = `Proposal #${id} for ${symbol}: ${why}`;
          appendMessage(db, { chatId, author: agentName, text, cycleId, ts: now });
          countCycleMessage(db, cycleId);
          db.eventLog?.append({
            type: "proposal.submitted",
            subject: `proposal:${id}`,
            payload: { id, ticker: symbol },
            actor: agentName,
          });
          return id;
        });
        return { id, status: "pending" };
      },
    }),
  ];
}
