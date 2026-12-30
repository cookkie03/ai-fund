/** When and how the Market Analyst runs outside the ticker cycles, and its fixed pre-market activation. */
import { executeTool, HarnessError, type ChatMessage, type ToolCall } from "../agents/types.ts";
import { toIso } from "../clock.ts";
import { errorText, logger } from "../log.ts";
import { addTradingDays, dayOf, premarketAt, translateTask, type ScheduledTask } from "../scheduling/tasks.ts";
import { appendMessage, getOrCreateChat, listMessages, setAgentStatus } from "../storage/office/agents.ts";
import { enqueueScheduledTask } from "../storage/office/cycles.ts";
import { listWatchlist } from "../storage/office/tickers.ts";
import { toolsFor } from "../tools/environment.ts";
import { buildAgentSpec, llmCallRecord } from "./agent-specs.ts";
import { isPortfolioManager, nowText, toolContextFor, type Office } from "./context.ts";

const log = logger("workflows.market-analyst");

const AGENT = "market_analyst";

/** Whether the name is one of the Market Analyst. */
export function isMarketAnalyst(agent: string): boolean {
  return ["market", AGENT].includes(agent.toLowerCase().trim());
}

/**
 * Schedules a PM task for each monitored ticker the message is about. The scheduler starts it when a slot is
 * free, or adds it to the ticker's running cycle.
 */
function wakePortfolioManager(office: Office, monitored: Set<string>, topic: string, text: string): void {
  const upper = text.toUpperCase();
  const named = [...monitored].filter((symbol) => symbol === topic.toUpperCase().trim() || upper.includes(symbol));
  for (const symbol of named.sort()) {
    const taskId = enqueueScheduledTask(office.db, {
      agent: "portfolio_manager",
      chat: symbol,
      whenTs: nowText(office),
      source: "market_message",
      reason: `Market Analyst message: ${Array.from(text).slice(0, 80).join("")}`,
      data: { ticker: symbol, market_message: text },
    });
    office.db.eventLog?.append({
      type: "task.enqueued",
      subject: `task:${taskId}`,
      payload: { task_id: taskId, chat: symbol, source: "market_message" },
      actor: AGENT,
    });
  }
}

/** Runs the Market Analyst on the theme chat of the task. */
export async function activateMarketAnalyst(office: Office, task: ScheduledTask): Promise<void> {
  const { db } = office;
  const theme = task.chat.trim();
  const chatId = getOrCreateChat(db, AGENT, theme);
  appendMessage(db, { chatId, author: "system", text: translateTask(task), ts: nowText(office) });

  const context = toolContextFor(office);
  const tools = toolsFor(context, AGENT, { chatId });
  const monitored = new Set(listWatchlist(db).map((row) => row.ticker.toUpperCase()));
  for (const position of await context.broker.getPositions()) monitored.add(position.symbol.toUpperCase());

  /** Runs one tool call and wakes the Portfolio Manager when the analyst writes to it. */
  const runTool = async (call: ToolCall): Promise<string> => {
    const text = await executeTool(tools, call);
    if (text.startsWith("Error:")) {
      log.warning(`Tool ${call.name} of the Market Analyst: ${text}`);
    } else if (call.name === "send_message" && isPortfolioManager(String(call.args.to_agent))) {
      wakePortfolioManager(office, monitored, String(call.args.ticker_or_theme), String(call.args.text));
    }
    return text;
  };

  const spec = buildAgentSpec(AGENT, office.settings, office.env, db);
  const messages: ChatMessage[] = listMessages(db, chatId).map(({ author, text }) => ({
    role: author === AGENT ? "assistant" : "user",
    content: text,
    name: author,
  }));

  setAgentStatus(db, { agent: AGENT, status: "working", currentTask: { theme }, ts: nowText(office) });
  try {
    await office.harness.run(spec, messages, tools, {
      runTool,
      maxReplies: office.settings.budgets.market_analyst_activation_budget,
      onReply: (reply) => office.registry?.enqueue(llmCallRecord(spec, chatId, reply, nowText(office))),
      signal: office.stopping.signal,
      labels: { theme, chat_id: chatId },
    });
  } catch (error) {
    if (!(error instanceof HarnessError)) throw error;
    log.warning(`Market Analyst run on ${theme} failed: ${errorText(error)}`);
  } finally {
    setAgentStatus(db, { agent: AGENT, status: "idle", ts: nowText(office) });
  }
}

/** Schedules the next pre-market run of the Market Analyst, once; macro events wake it from the macro alerts. */
export function ensureFixedMarketAnalystActivations(office: Office, now: Date = office.flow.clock()): number[] {
  const premarket = office.settings.schedule.premarket_open;
  const today = dayOf(now);
  let at = premarketAt(today, premarket);
  if (now > at || at.getUTCDay() % 6 === 0) {
    at = premarketAt(addTradingDays(today, 1, toolContextFor(office).calendar), premarket);
  }
  const waiting = office.db.get(
    "SELECT id FROM scheduled_tasks WHERE agent = 'market_analyst' AND source = 'fixed_base' " +
      "AND SUBSTR(when_ts, 1, 10) = ? AND (reason LIKE '%pre-market%' OR data_json LIKE '%\"type\": \"pre_market\"%') " +
      "LIMIT 1",
    dayOf(at),
  );
  if (waiting) return [];
  return [
    enqueueScheduledTask(office.db, {
      agent: AGENT,
      chat: "Macro",
      whenTs: toIso(at),
      source: "fixed_base",
      reason: "Fixed base pre-market activation",
      data: { type: "pre_market" },
    }),
  ];
}
