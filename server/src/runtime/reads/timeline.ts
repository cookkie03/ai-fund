/** Operational timeline: what happened, what has a time in the future, and what fires only on a condition. */
import { toIso } from "../../clock.ts";
import type { OfficeDb } from "../../storage/office-db.ts";
import type { ReadContext } from "../types.ts";
import { calendarEvents } from "./news.ts";
import { runningSettings } from "./settings.ts";

// The events worth a line on the timeline; the rest (chat messages, tool calls, syncs) would only hide them.
const PAST_TYPES = [
  "task.delivered", "task.merged", "task.moved", "task.cancelled", "cycle.closed", "proposal.submitted",
  "proposal.decided", "order.created", "order.approved", "order.rejected", "order.status_changed",
  "trade.opened", "trade.reduced", "trade.closed", "trade.reviewed", "halt.changed", "runtime.started",
  "runtime.stopped",
];
const CALENDAR_DAYS = 14;

/** Published macro and earnings dates of the next two weeks. */
function calendarAhead(context: ReadContext, now: Date, ticker: string | null) {
  const until = new Date(now.getTime() + CALENDAR_DAYS * 86_400_000);
  return calendarEvents(context, { from: toIso(now), to: toIso(until) })
    .filter((event) => ticker === null || event.ticker === ticker)
    .map((event) => ({
      id: `calendar:${event.id}`,
      ts: event.ts,
      type: event.kind,
      ticker: event.ticker,
      agent: null,
      source: event.source,
      reason: event.title,
      attempts: 0,
    }));
}

/** The orders that wait for an approval, at the time they expire: all together, when the job runs. */
function ordersToApprove(context: ReadContext, ticker: string | null) {
  const expiry = context.status().nextRuns.expire_pending;
  if (!expiry) return [];
  return context.db.all(
    "SELECT id, ticker, side FROM orders WHERE approval_status = 'pending' AND (? IS NULL OR ticker = ?)",
    ticker, ticker,
  ).map((row) => ({
    id: `order:${row.id}`,
    ts: expiry.replace("+00:00", "Z"),
    type: "order_expiry",
    ticker: row.ticker,
    agent: null,
    source: null,
    reason: `Order #${row.id} to ${row.side} ${row.ticker} expires without your approval`,
    attempts: 0,
  }));
}

/** The alert rules in force and the tickers they watch. Nobody can know when they will fire. */
function armedRules(context: ReadContext, ticker: string | null) {
  const { alerts } = runningSettings(context);
  /** The symbols returned by a query. */
  const symbols = (sql: string) => context.db.all(sql).map((row) => String(row.symbol));
  const held = symbols("SELECT DISTINCT UPPER(ticker) AS symbol FROM trades WHERE closed_ts IS NULL");
  const watched = symbols("SELECT UPPER(ticker) AS symbol FROM watchlist");
  const rules = [
    { kind: "price", tickers: [...new Set([...held, ...watched])].sort(), settings: alerts.price },
    { kind: "earnings", tickers: [...held].sort(), settings: alerts.earnings },
    { kind: "calendar", tickers: [] as string[], settings: alerts.calendar },
    // It watches the whole market, not an instrument.
    { kind: "market", tickers: [] as string[], settings: alerts.market_shock },
  ];
  return ticker === null ? rules : rules.filter((rule) => rule.tickers.includes(ticker));
}

/** Stored events, with the ticker, source and reason taken from the task or order they are about. */
function pastEvents(db: OfficeDb, ticker: string | null, agent: string | null, limit: number) {
  return db.all(
    `SELECT * FROM (
         SELECT e.id, e.ts, e.type, e.actor,
                -- a trade review's chat is "review:<trade id>": its ticker is in the task's data
                UPPER(COALESCE(json_extract(e.payload, '$.ticker'), o.ticker,
                               json_extract(t.data_json, '$.ticker'), t.chat)) AS ticker,
                COALESCE(t.agent, e.actor) AS agent,
                t.source AS source,
                COALESCE(t.reason, json_extract(e.payload, '$.reason'), p.reason) AS reason,
                COALESCE(json_extract(e.payload, '$.outcome'), json_extract(e.payload, '$.exit_reason'),
                         json_extract(e.payload, '$.status'),
                         json_extract(e.payload, '$.decision_quality')) AS status,
                json_extract(e.payload, '$.halted') AS halted,
                o.id AS order_id, o.side AS side,
                json_extract(e.payload, '$.cycle_id') AS cycle_id
         FROM events e
         LEFT JOIN orders o ON o.id = json_extract(e.payload, '$.order_id')
         LEFT JOIN scheduled_tasks t
             ON e.type LIKE 'task.%' AND t.id = CAST(json_extract(e.payload, '$.task_id') AS INTEGER)
         -- proposal events name their proposal; order events reach it through the order (#99)
         LEFT JOIN proposals p
             ON p.id = CASE WHEN e.type LIKE 'proposal.%' THEN json_extract(e.payload, '$.id') ELSE o.proposal_id END
         WHERE e.type IN (${PAST_TYPES.map(() => "?").join(", ")})
     )
     WHERE (? IS NULL OR ticker = ?) AND (? IS NULL OR agent = ?)
     ORDER BY id DESC LIMIT ?`,
    ...PAST_TYPES, ticker, ticker, agent, agent, limit,
  );
}

/** Pending scheduled tasks, at the time of their next attempt. */
function plannedTasks(db: OfficeDb, ticker: string | null, agent: string | null, limit: number) {
  return db.all(
    `SELECT * FROM (
         SELECT 'task:' || id AS id, COALESCE(next_attempt_ts, when_ts) AS ts, 'task' AS type,
                UPPER(COALESCE(json_extract(data_json, '$.ticker'), chat)) AS ticker,
                agent, source, reason, attempts
         FROM scheduled_tasks WHERE status = 'pending'
     )
     WHERE (? IS NULL OR ticker = ?) AND (? IS NULL OR agent = ?)
     ORDER BY ts LIMIT ?`,
    ticker, ticker, agent, agent, limit,
  );
}

/**
 * Three lists for the office, one ticker or one agent: `past` (newest first), `planned` (soonest first) and
 * `armed` rules, which have no time.
 */
export function timeline(
  context: ReadContext,
  args: { ticker?: string | null; agent?: string | null; limit?: number } = {},
) {
  const ticker = args.ticker ? args.ticker.toUpperCase().trim() : null;
  const agent = args.agent ?? null;
  const limit = Math.max(1, Math.min(args.limit ?? 100, 500));
  const now = context.clock();
  const planned: { ts: string; [key: string]: unknown }[] = plannedTasks(context.db, ticker, agent, limit) as any;
  if (agent === null) planned.push(...calendarAhead(context, now, ticker), ...ordersToApprove(context, ticker));
  return {
    now: toIso(now),
    past: pastEvents(context.db, ticker, agent, limit),
    planned: planned.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0)),
    armed: agent === null ? armedRules(context, ticker) : [],
  };
}
