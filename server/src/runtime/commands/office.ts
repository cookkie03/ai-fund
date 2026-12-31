/** The commands about the agents' work: tasks, chat, watchlist, dossier, reviews, annotations and inbox. */
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { parseIso, toIso } from "../../clock.ts";
import { logger } from "../../log.ts";
import { makeExternalAlertTask } from "../../scheduling/tasks.ts";
import { appendMessage, getOrCreateChat } from "../../storage/office/agents.ts";
import {
  cancelPendingTask, enqueueScheduledTask, getScheduledTask, movePendingTask,
} from "../../storage/office/cycles.ts";
import { closedTrades, insertTradeReview } from "../../storage/office/reviews.ts";
import { writeDossierSection } from "../../storage/office/tickers.ts";
import { markInboxRead } from "../../storage/office/versions.ts";
import { addToWatchlist, removeFromWatchlist } from "../../tools/watchlist.ts";
import { done, external, id, local, refused, text, type CommandContext, type CommandTable } from "./types.ts";

const log = logger("runtime.commands");

/** The command's current time as stored text. */
const now = (context: CommandContext) => toIso(context.clock());

/** Queues a task and tells the cockpit; returns its id. */
function enqueue(
  context: CommandContext,
  actor: string,
  task: Parameters<typeof enqueueScheduledTask>[1],
  payload: Record<string, unknown>,
): number {
  const taskId = enqueueScheduledTask(context.db, task);
  context.events.append({
    type: "task.enqueued", subject: `task:${taskId}`, payload: { task_id: taskId, ...payload }, actor,
  });
  return taskId;
}

const enqueueTask = local(
  "EnqueueTask",
  z.strictObject({ agent: z.string(), ticker: z.string(), reason: z.string(), when_ts: z.string().nullish() }),
  (context, input, { actor }) => {
    const ticker = input.ticker.toUpperCase().trim();
    const agent = input.agent.trim();
    const reason = input.reason.trim();
    const whenTs = input.when_ts?.trim() || now(context);
    const taskId = context.db.transaction(() =>
      enqueue(
        context, actor,
        { agent, chat: ticker, whenTs, source: "manual", reason, data: { ticker, manual: true } },
        { agent, ticker, reason, when_ts: whenTs },
      ));
    return done({ task_id: taskId, due: whenTs });
  },
);

const changeTask = local(
  "ChangeTask",
  z.strictObject({
    task_id: id,
    action: z.enum(["cancel", "run_now", "move"]),
    when_ts: z.iso.datetime({ offset: true }).nullish(),
  }).refine((input) => (input.action === "move") === Boolean(input.when_ts), {
    message: "when_ts goes with the action move, and only with it",
  }),
  (context, input, { actor }) => {
    const { db } = context;
    const { task_id: taskId, action } = input;
    const task = getScheduledTask(db, taskId);
    if (!task) return refused(`Task ${taskId} does not exist.`);
    if (action === "cancel" && task.source === "trade_review") {
      return refused("The review of a closed trade cannot be cancelled: the next start would queue it again.");
    }
    const current = now(context);
    const when = input.when_ts ? toIso(parseIso(input.when_ts)) : current;
    if (action === "move" && parseIso(when) <= parseIso(current)) return refused("The new time is already past.");
    return db.transaction(() => {
      const changed = action === "cancel" ? cancelPendingTask(db, taskId) : movePendingTask(db, taskId, when);
      if (!changed) {
        return refused(`Task ${taskId} is not in the queue any more: ${getScheduledTask(db, taskId)!.status}.`);
      }
      context.events.append({
        type: action === "cancel" ? "task.cancelled" : "task.moved",
        subject: `task:${taskId}`,
        payload: { task_id: taskId, when_ts: action === "cancel" ? null : when },
        actor,
      });
      return done({ task_id: taskId });
    });
  },
);

const say = local(
  "Say",
  z.strictObject({ agent: z.string(), chat: z.string().default(""), topic: z.string().nullish(), text: z.string() }),
  (context, input, { actor }) => {
    const { db } = context;
    const agent = input.agent.trim();
    const topic = (input.chat || input.topic || "").trim();
    const message = input.text.trim();
    return db.transaction(() => {
      const chatId = getOrCreateChat(db, agent, topic);
      const messageId = appendMessage(db, { chatId, author: "user", text: message, kind: "original", ts: now(context) });
      context.events.append({
        type: "message.appended",
        subject: `chat:${chatId}`,
        payload: { chat_id: chatId, message_id: messageId, agent, topic, text: message },
        actor,
      });
      const data: { message_id: number; chat_id: number; task_id?: number } = {
        message_id: messageId, chat_id: chatId,
      };
      // A message to the Portfolio Manager also wakes it up.
      if (["pm", "portfolio_manager"].includes(agent.toLowerCase())) {
        const ticker = topic.toUpperCase();
        data.task_id = enqueue(
          context, actor,
          {
            agent: "portfolio_manager", chat: ticker, whenTs: now(context), source: "manual", reason: message,
            data: { ticker, from_user_say: true },
          },
          { agent: "portfolio_manager", ticker, reason: message },
        );
      }
      return done(data);
    });
  },
);

const addWatchlist = local(
  "AddWatchlist",
  z.strictObject({ ticker: z.string(), note: z.string().nullish() }),
  (context, input, { actor }) => {
    const ticker = input.ticker.toUpperCase().trim();
    const reason = input.note?.trim() || `Added by ${actor}`;
    addToWatchlist(context.db, { ticker, reason, actor, addedTs: now(context) });
    return done({ ticker });
  },
);

const removeWatchlist = local(
  "RemoveWatchlist",
  z.strictObject({ ticker: z.string() }),
  (context, input, { actor }) => {
    const ticker = input.ticker.toUpperCase().trim();
    try {
      const removed = removeFromWatchlist(context.db, { ticker, reason: `Removed by ${actor}`, actor });
      return removed ? done({ ticker }) : refused([], { ticker });
    } catch (error) {
      log.warning(`${ticker} kept in the watchlist`, error);
      return refused((error as Error).message, { ticker });
    }
  },
);

const addDossierNote = local(
  "AddDossierNote",
  z.strictObject({
    ticker: z.string().regex(/^[A-Za-z0-9.\-]+$/).max(32),
    text: text(1, 10000),
  }),
  (context, input, { actor }) => {
    const body = input.text.trim();
    if (!body) return refused("Note text is required");
    const ticker = input.ticker.toUpperCase();
    const ts = now(context);
    const note = { id: randomUUID(), author: actor, text: body, ts };
    const version = writeDossierSection(context.db, { ticker, section: "notes", value: note, author: actor, ts });
    return done({ ticker, version, note });
  },
);

const reviewTrade = local(
  "ReviewTrade",
  z.strictObject({
    trade_id: id,
    decision_quality: z.enum(["good", "mixed", "poor"]),
    reasoning: text(1, 5000).refine((value) => /\S/.test(value), { message: "The reasoning is empty" }),
    lesson: text(0, 300).nullish(),
  }),
  (context, input, { actor }) => {
    if (actor !== "cockpit") return refused("This review is signed by Luca: only the cockpit can add it");
    const { db } = context;
    const tradeId = input.trade_id;
    return db.transaction(() => {
      const [trade] = closedTrades(db, { tradeId });
      if (!trade) return refused(`Trade #${tradeId} does not exist or is still open`);
      const version = insertTradeReview(db, {
        tradeId,
        author: "luca",
        decisionQuality: input.decision_quality,
        reasoning: input.reasoning.trim(),
        lesson: input.lesson?.trim() || null,
        evidence: {},
        ts: now(context),
      });
      context.events.append({
        type: "trade.reviewed",
        subject: `trade:${tradeId}`,
        payload: { trade_id: tradeId, ticker: trade.ticker, decision_quality: input.decision_quality },
        actor: "luca",
      });
      return done({ trade_id: tradeId, version });
    });
  },
);

const POINT = "drawing points require finite numeric time and price"; // zod refuses NaN and infinity too
const point = z.looseObject(
  { time: z.number({ error: POINT }), price: z.number({ error: POINT }) },
  { error: "invalid drawing point" },
);
const SHAPE = "drawing requires a type and points";
const drawing = z.looseObject(
  { type: z.string({ error: SHAPE }), points: z.array(point, { error: SHAPE }).min(1, SHAPE) },
  { error: SHAPE },
);

const upsertAnnotation = local(
  "UpsertAnnotation",
  z.strictObject({ id: text(1), ticker: text(1), timeframe: z.string().nullish(), drawing }),
  (context, input, { actor }) => {
    const { db } = context;
    const ticker = input.ticker.trim().toUpperCase();
    const timeframe = input.timeframe ?? null;
    const drawingJson = JSON.stringify(input.drawing);
    const ts = now(context);
    return db.transaction(() => {
      const existing = db.get("SELECT * FROM chart_annotations WHERE id = ?", input.id);
      if (existing?.status === "struck") return refused("Annotation is struck");
      // Compared as values: rows written earlier may be spaced differently.
      const unchanged = existing && existing.ticker === ticker && existing.timeframe === timeframe &&
        isDeepStrictEqual(JSON.parse(existing.drawing_json), input.drawing);
      if (unchanged) return done({ id: input.id });
      db.run(
        "INSERT INTO chart_annotations (id, ticker, timeframe, drawing_json, author, status, created_at, updated_at) " +
          "VALUES (?, ?, ?, ?, ?, 'active', ?, ?) ON CONFLICT(id) DO UPDATE SET ticker = excluded.ticker, " +
          "timeframe = excluded.timeframe, drawing_json = excluded.drawing_json, updated_at = excluded.updated_at",
        input.id, ticker, timeframe, drawingJson, actor, ts, ts,
      );
      context.events.append({
        type: existing ? "annotation.updated" : "annotation.created",
        subject: `annotation:${input.id}`,
        payload: { id: input.id, ticker },
        actor,
      });
      return done({ id: input.id });
    });
  },
);

const strikeAnnotation = local(
  "StrikeAnnotation",
  z.strictObject({ id: z.string() }),
  (context, input, { actor }) => {
    const { db } = context;
    return db.transaction(() => {
      const existing = db.get("SELECT * FROM chart_annotations WHERE id = ?", input.id);
      if (!existing) return refused("Annotation not found");
      if (existing.status === "active") {
        const ts = now(context);
        db.run(
          "UPDATE chart_annotations SET status = 'struck', struck_by = ?, struck_at = ?, updated_at = ? WHERE id = ?",
          actor, ts, ts, input.id,
        );
        context.events.append({
          type: "annotation.struck",
          subject: `annotation:${input.id}`,
          payload: { id: input.id, ticker: existing.ticker },
          actor,
        });
      }
      return done({ id: input.id });
    });
  },
);

/** Runs after the command has answered: vendors can take minutes. */
async function refreshInBackground(
  context: CommandContext, force: boolean, kinds: string[] | null, actor: string,
): Promise<void> {
  try {
    const result = await context.refreshData(force, kinds);
    context.events.append({
      type: "data.refreshed",
      subject: "data",
      payload: { kinds, force, count: Object.keys(result ?? {}).length },
      actor,
    });
  } catch (error) {
    // Nobody waits for this promise: the log is where the failure shows.
    log.error("Async refresh_data failed", error);
  }
}

const refreshData = external(
  "RefreshData",
  z.strictObject({ kinds: z.array(z.string()).nullish(), force: z.boolean().default(false) }),
  async (context, input, { actor }) => {
    const kinds = input.kinds ?? null;
    void refreshInBackground(context, input.force, kinds, actor);
    return done({ status: "accepted", kinds });
  },
);

const markRead = local(
  "MarkInboxRead",
  z.strictObject({ item_id: z.int() }),
  (context, input, { actor }) => {
    const itemId = input.item_id;
    context.db.transaction(() => {
      markInboxRead(context.db, itemId);
      context.events.append({
        type: "inbox.changed", subject: `inbox:${itemId}`, payload: { item_id: itemId, read: true }, actor,
      });
    });
    return done({ item_id: itemId });
  },
);

const ingestAlert = local(
  "IngestAlert",
  z.strictObject({
    ticker: z.string(),
    source: z.string(),
    reason: z.string(),
    data: z.record(z.string(), z.unknown()).default({}),
  }),
  (context, input, { actor }) => {
    const { ticker, source, reason } = input;
    const task = makeExternalAlertTask(source, ticker, reason, context.clock(), input.data);
    const taskId = context.db.transaction(() =>
      enqueue(
        context, actor,
        {
          agent: task.agent, chat: task.chat, whenTs: now(context), source: task.source, reason: task.reason,
          data: task.data,
        },
        { ticker, source, reason },
      ));
    return done({ task_id: taskId });
  },
);

export const officeCommands = {
  enqueue_task: enqueueTask,
  change_task: changeTask,
  say,
  add_watchlist: addWatchlist,
  remove_watchlist: removeWatchlist,
  add_dossier_note: addDossierNote,
  review_trade: reviewTrade,
  upsert_annotation: upsertAnnotation,
  strike_annotation: strikeAnnotation,
  refresh_data: refreshData,
  mark_inbox_read: markRead,
  ingest_alert: ingestAlert,
} satisfies CommandTable;
