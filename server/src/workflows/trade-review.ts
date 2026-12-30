/** The review of a closed trade: the ticker agent judges the decision first, then sees the result. */
import { z } from "zod";
import {
  executeTool, HarnessError, RunCancelled, type AgentSpec, type ToolSpec,
} from "../agents/types.ts";
import { tradeFacts } from "../analysis/trade-results.ts";
import { toIso } from "../clock.ts";
import { errorText, logger } from "../log.ts";
import { loadPrompt } from "../prompts/loader.ts";
import type { ScheduledTask } from "../scheduling/tasks.ts";
import { getOrCreateChat } from "../storage/office/agents.ts";
import { markScheduledTask } from "../storage/office/cycles.ts";
import { getOrder, getTrade, type TradeRow } from "../storage/office/orders.ts";
import {
  cycleMessagesBefore, dossierBefore, hasAgentReview, insertTradeReview, newsBefore, queueTradeReview,
  tradesToReview, type DecisionQuality,
} from "../storage/office/reviews.ts";
import { addInbox, latestPromptVersion } from "../storage/office/versions.ts";
import { buildAgentSpec, checkDailyBudget, llmCallRecord } from "./agent-specs.ts";
import { nowText, type Office } from "./context.ts";

const log = logger("workflows.trade-review");

const MAX_REPLIES = 3; // a model that calls the tool wrongly can read the error and try again
const MAX_MESSAGE_CHARS = 1500;
const DOSSIER_SECTIONS = ["thesis", "desks", "risk", "notes", "lessons"];
const DAY_MS = 86_400_000;

const decisionInput = z.object({
  decision_quality: z.enum(["good", "mixed", "poor", "not_assessable"]),
  reasoning: z.string().min(1).max(2000).describe("Why, pointing to the evidence"),
});
const lessonInput = z.object({ lesson: z.string().min(1).max(300).describe("One sentence") });

/** The model ended without giving its answer. */
export class ReviewFailed extends Error {}

/** At startup: queues the reviews lost when the previous process stopped. */
export function queueMissingTradeReviews(office: Office): void {
  for (const trade of tradesToReview(office.db)) {
    queueTradeReview(office.db, { tradeId: trade.id, ticker: trade.ticker, nowTs: nowText(office) });
  }
}

type Sources = {
  known_until: string;
  proposal_id: number | null;
  dossier_version: number | null;
  message_ids: number[];
  news_ids: number[];
};

/** What was known when the entry order was created: the text for the model, and where it comes from. */
function knownBeforeEntry(office: Office, trade: TradeRow): [string, Sources] {
  const { db } = office;
  const order = getOrder(db, trade.entry_order_id)!;
  const until = order.created_ts;
  const proposal = db.get<Record<string, any>>("SELECT * FROM proposals WHERE id = ?", order.proposal_id);
  const dossier = dossierBefore(db, trade.ticker, until);
  const messages = proposal ? cycleMessagesBefore(db, { cycleId: proposal.cycle_id, ts: until }) : [];
  const news = newsBefore(db, { ticker: trade.ticker, ts: until });
  const known = {
    date: until,
    order: JSON.parse(order.draft_json),
    proposal: proposal
      ? {
          direction: proposal.direction,
          conviction: proposal.conviction,
          agent_reason: proposal.reason,
          portfolio_manager_reason: proposal.decision_reason,
        }
      : "not recorded",
    dossier: dossier
      ? Object.fromEntries(DOSSIER_SECTIONS.filter((name) => name in dossier).map((name) => [name, dossier[name]]))
      : "not recorded",
    messages: messages.map((m) => `${m.ts} ${m.author}: ${Array.from(m.text).slice(0, MAX_MESSAGE_CHARS).join("")}`),
    news: news.map((n) => `${n.published_at} ${n.headline}`),
  };
  const sources = {
    known_until: until,
    proposal_id: proposal?.id ?? null,
    dossier_version: dossier?.version ?? null,
    message_ids: messages.map((m) => m.id),
    news_ids: news.map((n) => n.id),
  };
  return [JSON.stringify(known, null, 1), sources];
}

/** Runs the agent with one tool, which only collects its answer, and returns that answer. */
async function ask<Input extends z.ZodObject>(
  office: Office, spec: AgentSpec, trade: TradeRow, text: string,
  tool: { name: string; description: string; input: Input },
): Promise<z.infer<Input>> {
  const answers: z.infer<Input>[] = [];
  const chatId = getOrCreateChat(office.db, spec.name, trade.ticker);
  const collector: ToolSpec = {
    ...tool,
    /** Keeps the answer the model gave through the tool. */
    execute(args) {
      answers.push(args as z.infer<Input>);
      return "recorded";
    },
  };
  try {
    await office.harness.run(spec, [{ role: "user", content: text }], [collector], {
      runTool: (call) => executeTool([collector], call),
      maxReplies: MAX_REPLIES,
      onReply: (reply) => office.registry?.enqueue(llmCallRecord(spec, chatId, reply, nowText(office))),
      keepGoing: () => answers.length === 0,
      signal: office.stopping.signal,
      labels: { ticker: trade.ticker, trade_id: trade.id, chat_id: chatId },
    });
  } catch (error) {
    // An answer already given counts, however the run ended.
    if (!(error instanceof HarnessError) || answers.length === 0) throw error;
  }
  const answer = answers[0];
  if (!answer) throw new ReviewFailed(`The model did not call ${tool.name}`);
  return answer;
}

/** A flat object as Python's `json.dumps` writes it, which the second prompt quotes. */
function pythonDumps(answer: Record<string, string>): string {
  /** Writes a text as a JSON string using only ASCII characters. */
  const quoted = (value: string) =>
    JSON.stringify(value).replace(/[\u007f-\uffff]/g, (char) => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0"));
  return `{${Object.entries(answer).map(([key, value]) => `${quoted(key)}: ${quoted(value)}`).join(", ")}}`;
}

/** Stores the agent's review, unless another run got there first. */
function saveReview(
  office: Office, trade: TradeRow, quality: DecisionQuality, reasoning: string, lesson: string | null,
  sources: Sources,
): void {
  const { db } = office;
  const author = `ticker:${trade.ticker}`;
  db.transaction(() => {
    if (hasAgentReview(db, trade.id)) return;
    insertTradeReview(db, {
      tradeId: trade.id, author, decisionQuality: quality, reasoning, lesson, evidence: sources, ts: nowText(office),
    });
    db.eventLog?.append({
      type: "trade.reviewed",
      subject: `trade:${trade.id}`,
      payload: { trade_id: trade.id, ticker: trade.ticker, decision_quality: quality },
      actor: author,
    });
  });
}

/** Writes the review of a closed trade, once; marks it not assessable when facts are missing. */
async function reviewTrade(office: Office, tradeId: number): Promise<void> {
  const { db, settings } = office;
  if (hasAgentReview(db, tradeId)) return;
  const trade = getTrade(db, tradeId)!;
  const [known, sources] = knownBeforeEntry(office, trade);
  /** Saves a "not assessable" review written by the system, with the reason. */
  const unknowable = (reason: string) =>
    saveReview(office, trade, "not_assessable", `Written by the system: ${reason}`, null, sources);
  if (trade.exit_price === null) return unknowable("the exit price is unknown.");
  if (sources.proposal_id === null && sources.dossier_version === null) {
    return unknowable("no thesis or proposal was recorded before the entry.");
  }

  const author = `ticker:${trade.ticker}`;
  checkDailyBudget(db, settings, author, office.flow.clock());
  const prompt = loadPrompt("trade_review", { latestVersion: (agent) => latestPromptVersion(db, agent) });
  const spec = {
    ...buildAgentSpec(author, settings, office.env, db), systemPrompt: prompt.text, promptHash: prompt.hash,
  };

  // Two separate runs: when the model judges the decision, the result is nowhere in its context.
  const first = `Step 1. Judge the decision to buy ${trade.ticker} with what was known then:\n${known}`;
  const verdict = await ask(office, spec, trade, first, {
    name: "judge_decision", description: "Step 1: the judgement of the decision.", input: decisionInput,
  });
  const second =
    `${known}\n\nYour judgement of the decision, already recorded: ${pythonDumps(verdict)}\n\n` +
    `Step 2. The result:\n${JSON.stringify(tradeFacts(trade), null, 1)}\nWrite the lesson.`;
  const { lesson } = await ask(office, spec, trade, second, {
    name: "record_lesson", description: "Step 2: the lesson.", input: lessonInput,
  });
  saveReview(office, trade, verdict.decision_quality, verdict.reasoning, lesson, sources);
}

/** Reviews the trade of the task; after a failure it is tried again later (1 minute, 2, 4... up to a day). */
export async function runTradeReview(office: Office, task: ScheduledTask): Promise<void> {
  try {
    await reviewTrade(office, Number(task.data.trade_id));
  } catch (error) {
    if (error instanceof RunCancelled) {
      log.info(`Review task ${task.taskId} stopped with the engine: it is queued again at the next start`);
      return;
    }
    const delay = Math.min(2 ** Math.min(task.attempts, 11) * 60_000, DAY_MS);
    const retry = toIso(new Date(office.flow.clock().getTime() + delay));
    log.error(`Review task ${task.taskId} failed, next attempt at ${retry}`, error);
    markScheduledTask(office.db, { taskId: Number(task.taskId), status: "pending", nextAttemptTs: retry });
    if (task.attempts === 0) {
      addInbox(office.db, {
        kind: "warning", text: `${task.reason} failed and will be retried: ${errorText(error)}`, ts: nowText(office),
      });
    }
  }
}
