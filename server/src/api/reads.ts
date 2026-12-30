/** GET /health and /read/*: the reads of an account over HTTP. */
import { Hono, type Context } from "hono";
import { z } from "zod";
import { periodStart } from "../analysis/portfolio-metrics.ts";
import { errorText } from "../log.ts";
import { analysisMap } from "../runtime/reads/analysis-map.ts";
import { bridgeActions, bridgeConversation, bridgeConversations } from "../runtime/reads/bridge.ts";
import { briefing } from "../runtime/reads/briefing.ts";
import { extractors } from "../runtime/reads/extractors.ts";
import { backups, health, runtimeHealth } from "../runtime/reads/health.ts";
import { calendarEvents, newsItem, newsItems, newsSources } from "../runtime/reads/news.ts";
import {
  agents, chat, chatTopics, cycle, cycles, inbox, scheduledTasks, toolCalls, usage,
} from "../runtime/reads/office.ts";
import { brokerOrders, order, orders, trades } from "../runtime/reads/orders.ts";
import {
  allocation, attribution, equityHistory, performance, portfolio, portfolioSummary, positions, riskGateRules,
  riskLimits, riskLimitsHistory,
} from "../runtime/reads/portfolio.ts";
import { agentConfigs, prompt, promptHistory, settings } from "../runtime/reads/settings.ts";
import {
  annotations, dossier, dossierHistory, dossiers, dossierVersion, proposals, tickerState, watchlist,
  watchlistActivity,
} from "../runtime/reads/tickers.ts";
import { timeline } from "../runtime/reads/timeline.ts";
import { closedTrades, tradeReviews } from "../runtime/reads/trade-reviews.ts";
import type { AccountRuntime } from "../runtime/types.ts";

/** A request that cannot be answered; `detail` is what the body says. */
export class ReadError extends Error {
  status: 404 | 422;
  detail: unknown;

  constructor(status: 404 | 422, detail: unknown) {
    super(typeof detail === "string" ? detail : JSON.stringify(detail));
    this.status = status;
    this.detail = detail;
  }
}

/** The query checked against its schema; a wrong or missing parameter is a 422 that names it. */
export function readQuery<T extends z.ZodType>(context: Context, schema: T): z.infer<T> {
  const result = schema.safeParse(context.req.query());
  if (result.success) return result.data;
  throw new ReadError(422, result.error.issues.map((issue) => ({
    loc: ["query", ...issue.path.map(String)], msg: issue.message,
  })));
}

// The query is text: these turn it into the value a read takes.
const integer = z.string().regex(/^\s*[+-]?\d+\s*$/, "Input should be a valid integer").transform(Number);
/** A query parameter that is a whole number between `min` and `max`, with a default. */
const bounded = (min: number, max: number, fallback: number) =>
  integer.pipe(z.number().min(min).max(max)).default(fallback);
const optionalId = z.union([z.literal("").transform(() => null), integer]).optional();
const text = z.string().optional();
const date = z.string().regex(/^\d{4}-\d\d-\d\d$/, "Input should be a date (YYYY-MM-DD)").optional();
const flag = z.string().transform((value) => value.toLowerCase()).pipe(z.stringbool()).default(false);
const DATE_TIME = /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:?\d\d)?$/;
/** An ISO date and time; `zoned` says in the message of the caller whether the zone was given. */
export const dateTime = z.string().regex(DATE_TIME, "Input should be a valid datetime").optional();
/** True when the time of a `dateTime` parameter says its zone. */
export const hasZone = (value: string) => /(Z|[+-]\d\d:?\d\d)$/.test(value);

type Query = Record<string, any>;
type Read = { schema: z.ZodType; run: (runtime: AccountRuntime, query: any) => unknown };

const none = z.object({});
/** Pairs the parameters a read accepts with the function that answers it. */
const read = <T extends z.ZodType, R>(schema: T, run: (runtime: AccountRuntime, query: z.output<T>) => R) =>
  ({ schema, run });
/** A read that takes no parameters. */
const plain = <R>(run: (runtime: AccountRuntime) => R) => ({ schema: none, run });
/** The parameters of a read that only takes `limit`. */
const limited = (fallback: number) => z.object({ limit: integer.default(fallback) });

/** `value`, or a 404 with `detail` when the read found nothing. */
function found<T>(value: T | null, detail: string): T {
  if (value === null) throw new ReadError(404, detail);
  return value;
}

/** An unknown period is the caller's mistake, not a failure of the read. */
function knownPeriod(period: string): string {
  try {
    periodStart(period, new Date());
  } catch (error) {
    throw new ReadError(422, errorText(error));
  }
  return period;
}

/** The usage between two dates; throws 422 when they lack a timezone or are in the wrong order. */
function usageRange(runtime: AccountRuntime, query: Query) {
  const times = [query.from, query.to].filter((value) => value !== undefined);
  if (!times.every(hasZone)) throw new ReadError(422, "Dates must include a timezone");
  if (query.from && query.to && Date.parse(query.from) > Date.parse(query.to)) {
    throw new ReadError(422, "from must precede to");
  }
  return usage(runtime, query);
}

/** `archived` of the conversations: absent, empty or "all" shows both. */
function archivedFilter(value: string | undefined): boolean | null {
  const name = value?.toLowerCase();
  if (name === undefined || ["", "all", "any", "none"].includes(name)) return null;
  return name === "true" || name === "1";
}

/** The ticker without outer spaces; throws 422 when it is empty. */
function requiredTicker(value: string): string {
  if (!value.trim()) throw new ReadError(422, "ticker is required");
  return value.trim();
}

/** Every read by API name. The cockpit takes the types of its filters and answers from here. */
export const READS = {
  equity_history: read(z.object({ from: text, to: text }), (rt, q) => equityHistory(rt, q)),
  portfolio_summary: plain(portfolioSummary),
  positions: plain(positions),
  allocation: plain(allocation),
  performance: read(
    z.object({ period: z.string().default("1M"), benchmark: z.string().default("SPY") }),
    (rt, q) => performance(rt, { period: knownPeriod(q.period), benchmark: q.benchmark || null }),
  ),
  attribution: read(
    z.object({ period: z.string().default("1M") }),
    (rt, q) => attribution(rt, { period: knownPeriod(q.period) }),
  ),
  risk_limits: plain(riskLimits),
  risk_limits_history: read(z.object({ limit: bounded(1, 500, 50) }), (rt, q) => riskLimitsHistory(rt, q)),
  risk_gate_rules: plain(riskGateRules),
  broker_orders: read(
    z.object({ limit: bounded(1, 500, 50), status: z.enum(["all", "open"]).default("all") }),
    (rt, q) => brokerOrders(rt, q),
  ),
  extractors: plain(extractors),
  settings: plain(settings),
  agent_configs: plain(agentConfigs),
  prompt: read(z.object({ agent: z.string() }), (rt, q) => prompt(rt, q)),
  prompt_history: read(
    z.object({ agent: z.string(), limit: bounded(1, 500, 50) }),
    (rt, q) => promptHistory(rt, q),
  ),
  runtime_health: plain(runtimeHealth),
  backups: plain(backups),
  tool_calls: read(
    z.object({
      agent: text,
      cycle: integer.pipe(z.number().min(1)).optional(),
      after: integer.pipe(z.number().min(0)).optional(),
      limit: bounded(1, 1000, 100),
    }),
    (rt, q) => toolCalls(rt, q),
  ),
  usage: read(z.object({ agent: text, from: dateTime, to: dateTime }), usageRange),
  annotations: read(z.object({ ticker: z.string(), include_struck: flag }), (rt, q) => annotations(rt, q)),
  closed_trades: read(
    z.object({
      ticker: text,
      exit_reason: z.enum(["tp", "sl", "pm_sell", "expired", "reconciled_unknown"]).optional(),
      result: z.enum(["win", "loss"]).optional(),
      closed_from: date,
      closed_to: date,
      limit: bounded(1, 500, 12),
    }),
    (rt, q) => closedTrades(rt, q),
  ),
  agents: plain(agents),
  chat_topics: read(z.object({ agent: z.string().default("") }), (rt, q) => {
    if (!q.agent.trim()) throw new ReadError(422, "agent is required");
    return chatTopics(rt, { agent: q.agent.trim() });
  }),
  health: plain(health),
  portfolio: plain(portfolio),
  orders: read(z.object({ status: text, ticker: text, limit: integer.default(50) }), (rt, q) => orders(rt, q)),
  order: read(z.object({ id: optionalId, order_id: optionalId }), (rt, q) =>
    found(order(rt, { id: q.id || q.order_id || 0 }), "Order not found")),
  trades: read(z.object({ status: text, ticker: text, limit: integer.default(50) }), (rt, q) => trades(rt, q)),
  trade_reviews: read(z.object({ trade_id: integer.default(0) }), (rt, q) =>
    found(tradeReviews(rt, q), "Closed trade not found")),
  cycles: read(z.object({ ticker: text, status: text, limit: integer.default(50) }), (rt, q) => cycles(rt, q)),
  cycle: read(z.object({ id: optionalId, cycle_id: optionalId }), (rt, q) =>
    found(cycle(rt, { id: q.id || q.cycle_id || 0 }), "Cycle not found")),
  analysis_map: read(z.object({ id: integer.default(0) }), (rt, q) =>
    found(analysisMap(rt, q), "Analysis not found")),
  chat: read(
    z.object({ agent: z.string().default(""), topic: z.string().default(""), limit: integer.default(50) }),
    (rt, q) => chat(rt, q),
  ),
  proposals: read(z.object({ status: text, ticker: text, limit: integer.default(50) }), (rt, q) => proposals(rt, q)),
  dossiers: read(limited(50), (rt, q) => dossiers(rt, q)),
  dossier: read(z.object({ ticker: z.string().default(""), version: optionalId }), (rt, q) => {
    const ticker = requiredTicker(q.ticker);
    const document = q.version == null ? dossier(rt, { ticker }) : dossierVersion(rt, { ticker, version: q.version });
    return found(document, "Dossier not found");
  }),
  dossier_history: read(z.object({ ticker: z.string().default(""), limit: integer.default(50) }), (rt, q) =>
    dossierHistory(rt, { ticker: requiredTicker(q.ticker), limit: q.limit })),
  ticker_state: read(z.object({ ticker: z.string().default("") }), (rt, q) => tickerState(rt, q) || {}),
  watchlist: plain(watchlist),
  watchlist_activity: read(limited(50), (rt, q) => watchlistActivity(rt, q)),
  inbox: read(z.object({ unread_only: text, limit: integer.default(50) }), (rt, q) => {
    const unread = ["true", "1"].includes(q.unread_only?.toLowerCase() ?? "");
    return inbox(rt, { unread_only: unread, limit: q.limit });
  }),
  scheduled_tasks: read(z.object({ status: text, limit: integer.default(50) }), (rt, q) => scheduledTasks(rt, q)),
  timeline: read(z.object({ ticker: text, agent: text, limit: integer.default(100) }), (rt, q) => timeline(rt, q)),
  news: read(
    z.object({
      ticker: text, theme: text, source_id: optionalId, provider: text, scope: text, q: text, before: text,
      limit: integer.default(50),
    }),
    (rt, q) => newsItems(rt, q),
  ),
  news_item: read(z.object({ id: integer.default(0) }), (rt, q) => found(newsItem(rt, q), "News item not found")),
  news_sources: plain(newsSources),
  calendar: read(z.object({ from: text, to: text, kind: text }), (rt, q) => calendarEvents(rt, q)),
  bridge_conversations: read(z.object({ limit: integer.default(50), q: text, archived: text }), (rt, q) =>
    bridgeConversations(rt, { limit: q.limit, q: q.q, archived: archivedFilter(q.archived) })),
  bridge_conversation: read(
    z.object({ id: optionalId, conversation_id: optionalId, limit: integer.default(100), before: optionalId }),
    (rt, q) => {
      const id = q.id ?? q.conversation_id;
      if (id == null) throw new ReadError(422, "id is required");
      return found(bridgeConversation(rt, { id, limit: q.limit, before: q.before }), "Bridge conversation not found");
    },
  ),
  bridge_actions: read(
    z.object({ status: text, conversation_id: optionalId, limit: integer.default(50) }),
    (rt, q) => bridgeActions(rt, q),
  ),
  briefing: read(z.object({ since: text }), (rt, q) => {
    const answer = briefing(rt, q);
    // Written in the background: a `briefing.updated` event makes the cockpit read again.
    if (answer.summary_text === null) void rt.ensureBriefingSummary(answer.since);
    return answer;
  }),
} satisfies Record<string, Read>;

export type Reads = typeof READS;
export const READ_NAMES = Object.keys(READS);

/** Answers a `ReadError` as `{"detail": ...}`; every other error goes on to the app. */
export async function answer(context: Context, work: () => unknown): Promise<Response> {
  try {
    return context.json((await work()) as object);
  } catch (error) {
    if (error instanceof ReadError) return context.json({ detail: error.detail }, error.status);
    throw error;
  }
}

/** `GET /health` and `GET /read/<name>` for the account `resolve` picks. */
export function readRoutes(resolve: (context: Context) => AccountRuntime): Hono {
  const app = new Hono();
  app.get("/health", (context) => answer(context, () => health(resolve(context))));
  app.get("/read/:name", (context) => {
    const name = context.req.param("name");
    const key = name.toLowerCase().replaceAll("-", "_");
    return answer(context, () => {
      const entry: Read | undefined = Object.hasOwn(READS, key) ? READS[key as keyof Reads] : undefined;
      if (!entry) throw new ReadError(404, `Read endpoint '${name}' not found`);
      return entry.run(resolve(context), readQuery(context, entry.schema));
    });
  });
  return app;
}
