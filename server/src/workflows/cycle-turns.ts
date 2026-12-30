/** One agent's turn in a cycle: what it is shown, its tools, the retries and who hears of a failure. */
import {
  executeTool, HarnessError, RunCancelled,
  type ChatMessage, type RunResult, type ToolCall, type ToolSpec,
} from "../agents/types.ts";
import { errorText, logger } from "../log.ts";
import { appendMessage, getOrCreateChat, listMessages, setAgentStatus } from "../storage/office/agents.ts";
import { addInbox } from "../storage/office/versions.ts";
import { toolsFor } from "../tools/environment.ts";
import { buildAgentSpec, checkDailyBudget, DailyBudgetExceeded, llmCallRecord } from "./agent-specs.ts";
import { isPortfolioManager, nowText, toolContextFor } from "./context.ts";
import { portfolioManagerDecided, type CycleRef } from "./cycle-decisions.ts";

const log = logger("workflows.cycle-turns");

// Market is part of the desk (Analyst Research = Market + Sentiment): it answers when written to in a cycle.
export const ANALYST_AGENTS = [
  "market_analyst", "sentiment_analyst", "technical_analyst", "fundamental_analyst", "risk_analyst",
];
const MAX_REPLIES = 12; // model replies in one agent turn, tools included
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** A cycle with, for each chat, the last message its agent has been given. */
export type Cycle = CycleRef & { lastSeen: Map<number, number>; nudges: number };

/** The ticker agent, which leads the cycle. */
export function coordinatorOf(cycle: CycleRef): string {
  return `ticker:${cycle.ticker}`;
}

/** Appends a message of this cycle to the chat of an agent on the ticker, or to the chat given. */
export function say(cycle: CycleRef, to: string | number, author: string, text: string): number {
  const { db } = cycle.office;
  const chatId = typeof to === "number" ? to : getOrCreateChat(db, to, cycle.ticker);
  return appendMessage(db, { chatId, author, text, cycleId: cycle.cycleId, ts: nowText(cycle.office) });
}

/** Where and when the agent is: the models otherwise assume their training date. */
function situationHeader(cycle: CycleRef): string {
  const now = cycle.office.flow.clock();
  const stamp = now.toISOString().slice(0, 16).replace("T", " ");
  return (
    `Current date and time: ${stamp} UTC (${WEEKDAYS[now.getUTCDay()]}). ` +
    `Cycle #${cycle.cycleId} on ticker ${cycle.ticker}. ` +
    "You work autonomously: no human answers in this chat, so do not ask questions and act with the tools."
  );
}

/** The chat as messages for the model, seen from this agent's side. */
function chatContext(cycle: CycleRef, agent: string, chatId: number): ChatMessage[] {
  return listMessages(cycle.office.db, chatId).map(({ author, text }) => ({
    role: author === agent ? "assistant" : author === "system" ? "system" : "user",
    content: text,
    name: author,
  }));
}

/** False, with a warning in the Inbox, when the agent has spent its daily budget. */
function hasDailyBudget(cycle: CycleRef, agent: string): boolean {
  const { db, settings, flow } = cycle.office;
  try {
    checkDailyBudget(db, settings, agent, flow.clock());
    return true;
  } catch (error) {
    if (!(error instanceof DailyBudgetExceeded)) throw error;
    addInbox(db, { kind: "warning", text: error.message, ts: nowText(cycle.office) });
    return false;
  }
}

/** Analysts the Portfolio Manager has written to in this cycle that have not yet taken their turn. */
function pendingAnalystReplies(cycle: Cycle): string[] {
  return ANALYST_AGENTS.filter((analyst) => {
    const chatId = getOrCreateChat(cycle.office.db, analyst, cycle.ticker);
    const { m } = cycle.office.db.get<{ m: number }>(
      "SELECT COALESCE(MAX(id), 0) AS m FROM messages WHERE chat_id = ? AND cycle_id = ? " +
        "AND author = 'portfolio_manager'",
      chatId, cycle.cycleId,
    )!;
    return m > (cycle.lastSeen.get(chatId) ?? 0);
  });
}

/** What a run that did not finish leaves behind, or null when it did nothing. */
function partialResult(done: ChatMessage[]): RunResult | null {
  const last = done.filter((message) => message.role === "assistant").at(-1);
  return last ? { run_id: "", content: last.content ?? "", finished: false, messages: done } : null;
}

/** Tells who must know that the agent failed three times. */
function reportFailure(cycle: Cycle, agent: string, chatId: number, error: HarnessError): void {
  const { office, ticker } = cycle;
  if (isPortfolioManager(agent) || agent.startsWith("ticker:")) {
    const name = isPortfolioManager(agent) ? "PM" : agent;
    addInbox(office.db, { kind: "error", text: `Failure of ${name} on ${ticker}: ${error.message}`, ts: nowText(office) });
    say(cycle, "portfolio_manager", "system", `Auto-deferred: persistent failure of ${agent} (${error.message}).`);
    return;
  }
  // A specialist: the error goes to its chat, and the coordinator goes on knowing it.
  const id = say(cycle, chatId, agent, `Error while processing agent ${agent}: ${error.message}`);
  cycle.lastSeen.set(chatId, Math.max(cycle.lastSeen.get(chatId) ?? 0, id));
  say(cycle, coordinatorOf(cycle), agent, `Error report from ${agent}: ${error.message}`);
}

/**
 * Runs the agent's turn; null when it failed, or had no budget, before doing anything. A failed run is retried
 * twice from where it stopped: the tools already executed are in `done` and do not run again.
 */
async function runAgent(
  cycle: Cycle, agent: string, chatId: number, tools: ToolSpec[], runTool: (call: ToolCall) => Promise<string>,
): Promise<RunResult | null> {
  const { office, ticker, cycleId } = cycle;
  const done: ChatMessage[] = [];
  let wait = 500;
  for (let attempt = 1; attempt <= 3; attempt++) {
    if (!hasDailyBudget(cycle, agent)) return partialResult(done);
    const spec = buildAgentSpec(agent, office.settings, office.env, office.db);
    spec.systemPrompt = `${spec.systemPrompt}\n\n${situationHeader(cycle)}`.trim();
    const labels = { cycle_id: cycleId, ticker, chat_id: chatId };
    setAgentStatus(office.db, { agent, status: "working", currentTask: labels, ts: nowText(office) });
    try {
      return await office.harness.run(spec, [...chatContext(cycle, agent, chatId), ...done], tools, {
        runTool,
        maxReplies: MAX_REPLIES,
        onReply: (reply) => office.registry?.enqueue(llmCallRecord(spec, chatId, reply, nowText(office))),
        // Asked between two model calls: stop once the PM has decided or the daily budget is spent.
        keepGoing: () =>
          !(isPortfolioManager(agent) && portfolioManagerDecided(cycle)) && hasDailyBudget(cycle, agent),
        signal: office.stopping.signal,
        labels,
      });
    } catch (error) {
      if (error instanceof RunCancelled || !(error instanceof HarnessError)) throw error;
      done.push(...error.messages);
      log.warning(`Run of ${agent} failed (attempt ${attempt} of 3): ${errorText(error)}`);
      if (attempt < 3) {
        await office.sleep(wait);
        wait *= 2;
      } else {
        reportFailure(cycle, agent, chatId, error);
      }
    } finally {
      setAgentStatus(office.db, { agent, status: "idle", ts: nowText(office) });
    }
  }
  return partialResult(done);
}

/** Lets the agent work until it stops asking for tools; also gives back whom it wrote to. */
export async function agentTurn(cycle: Cycle, agent: string, chatId: number) {
  const tools = toolsFor(toolContextFor(cycle.office), agent, { chatId, cycleId: cycle.cycleId });
  const sentTo = new Set<string>();

  /** Runs one tool call; blocks the Portfolio Manager's decision while it waits for analyst replies. */
  const runTool = async (call: ToolCall): Promise<string> => {
    if (isPortfolioManager(agent) && ["accept_order", "defer"].includes(call.name)) {
      const waiting = pendingAnalystReplies(cycle);
      if (waiting.length > 0) {
        return (
          `Error: decision not recorded. You just wrote to ${waiting.join(", ")}: ` +
          "wait for their contributions and decide on the next turn."
        );
      }
    }
    const text = await executeTool(tools, call);
    if (text.startsWith("Error:")) log.warning(`Tool ${call.name} of ${agent}: ${text}`);
    else if (call.name === "send_message") sentTo.add(JSON.parse(text).to_agent);
    return text;
  };

  return { result: await runAgent(cycle, agent, chatId, tools, runTool), sentTo };
}
