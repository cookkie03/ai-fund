/** Trade reviews, the closed trades that still need one, and what was known before an entry. */
import { systemClock, toIso } from "../../clock.ts";
import type { Database, Param } from "../database.ts";
import type { OfficeDb } from "../office-db.ts";
import { enqueueScheduledTask } from "./cycles.ts";
import type { MessageRow } from "./agents.ts";
import type { TradeRow } from "./orders.ts";

export type DecisionQuality = "good" | "mixed" | "poor" | "not_assessable";

export type TradeReviewRow = {
  id: number;
  trade_id: number;
  author: string;
  version: number;
  ts: string;
  decision_quality: DecisionQuality;
  reasoning: string;
  lesson: string | null;
  evidence_json: string;
};
export type LatestReview = Omit<TradeReviewRow, "id" | "trade_id" | "evidence_json">;
/** A closed trade with the two reasons of its proposal. */
export type ClosedTradeRow = TradeRow & { agent_reason: string | null; decision_reason: string | null };

// An opinion longer than this is cut in the text for the agents; the cockpit shows all of it.
const MAX_OPINION_CHARS = 300;

/**
 * Luca's latest review as the agents read it: signed, dated and quoted; `null` when there is none.
 * The agents learn what Luca wrote only from here: to hide his reviews from them, return `null`.
 * Example: `Luca's opinion (2026-06-09), decision poor: "The size was too large"`.
 */
export function lucaOpinion(reviews: LatestReview[]): string | null {
  const review = reviews.find((candidate) => candidate.author === "luca");
  if (!review) return null;
  let text = review.lesson || review.reasoning;
  const characters = Array.from(text);
  if (characters.length > MAX_OPINION_CHARS) text = characters.slice(0, MAX_OPINION_CHARS).join("") + "…";
  return `Luca's opinion (${review.ts.slice(0, 10)}), decision ${review.decision_quality}: ${JSON.stringify(text)}`;
}

/** Closed trades with the reasons of their proposal, newest first; an absent filter filters nothing. */
export function closedTrades(db: Database, filters: {
  tradeId?: number | null;
  ticker?: string | null;
  exitReason?: string | null;
  closedFrom?: string | null; // YYYY-MM-DD
  closedTo?: string | null; // YYYY-MM-DD
} = {}): ClosedTradeRow[] {
  const conditions = ["t.closed_ts IS NOT NULL"];
  const params: Param[] = [];
  /** Adds a filter to the query when a value is given. */
  const add = (condition: string, value: Param) => {
    if (value == null) return;
    conditions.push(condition);
    params.push(value);
  };
  add("t.id = ?", filters.tradeId);
  add("t.ticker = UPPER(TRIM(?))", filters.ticker);
  add("t.exit_reason = ?", filters.exitReason);
  add("DATE(t.closed_ts) >= ?", filters.closedFrom);
  add("DATE(t.closed_ts) <= ?", filters.closedTo);
  return db.all<ClosedTradeRow>(
    "SELECT t.*, p.reason AS agent_reason, p.decision_reason " +
      "FROM trades t JOIN orders o ON o.id = t.entry_order_id LEFT JOIN proposals p ON p.id = o.proposal_id " +
      `WHERE ${conditions.join(" AND ")} ORDER BY julianday(t.closed_ts) DESC, t.id DESC`,
    ...params,
  );
}

/** Adds a review and returns its version. Rows never change: a correction is the next version. */
export function insertTradeReview(db: OfficeDb, review: {
  tradeId: number;
  author: string;
  decisionQuality: DecisionQuality;
  reasoning: string;
  lesson: string | null;
  evidence: Record<string, unknown>;
  ts?: string;
}): number {
  const { tradeId, author } = review;
  return db.transaction(() => {
    const { version } = db.get<{ version: number }>(
      "SELECT COALESCE(MAX(version), 0) + 1 AS version FROM trade_reviews WHERE trade_id = ? AND author = ?",
      tradeId, author,
    )!;
    db.run(
      "INSERT INTO trade_reviews (trade_id, author, version, ts, decision_quality, reasoning, lesson, " +
        "evidence_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      tradeId, author, version, review.ts ?? toIso(systemClock()), review.decisionQuality, review.reasoning,
      review.lesson, JSON.stringify(review.evidence),
    );
    return version;
  });
}

/** True once the ticker agent has reviewed the trade. */
export function hasAgentReview(db: OfficeDb, tradeId: number): boolean {
  return db.get("SELECT 1 FROM trade_reviews WHERE trade_id = ? AND author LIKE 'ticker:%'", tradeId) !== undefined;
}

/** Closed trades without the agent's review, except those closed before reviews existed. */
export function tradesToReview(db: OfficeDb): TradeRow[] {
  return db.all<TradeRow>(
    "SELECT * FROM trades t WHERE closed_ts IS NOT NULL " +
      "AND julianday(closed_ts) >= (SELECT julianday(applied_at) FROM schema_version WHERE version = 18) " +
      "AND NOT EXISTS (SELECT 1 FROM trade_reviews r WHERE r.trade_id = t.id AND r.author LIKE 'ticker:%') " +
      "ORDER BY closed_ts",
  );
}

/** Queues the review of a closed trade; `null` when it is already waiting or done. */
export function queueTradeReview(db: OfficeDb, review: { tradeId: number; ticker: string; nowTs: string }): number | null {
  const { tradeId, ticker, nowTs } = review;
  const chat = `review:${tradeId}`;
  return db.transaction(() => {
    const waiting = db.get("SELECT 1 FROM scheduled_tasks WHERE chat = ? AND status = 'pending'", chat);
    if (waiting || hasAgentReview(db, tradeId)) return null;
    return enqueueScheduledTask(db, {
      agent: `ticker:${ticker}`,
      chat,
      whenTs: nowTs,
      source: "trade_review",
      reason: `Review of closed trade #${tradeId} on ${ticker}`,
      data: { trade_id: tradeId, ticker },
    });
  });
}

/** The current review of each author on a trade, the ticker agent's first. */
export function latestTradeReviews(db: OfficeDb, tradeId: number): LatestReview[] {
  return db.all<LatestReview>(
    "SELECT author, version, ts, decision_quality, reasoning, lesson FROM trade_reviews r " +
      "WHERE trade_id = ? AND version = (SELECT MAX(version) FROM trade_reviews " +
      "WHERE trade_id = r.trade_id AND author = r.author) ORDER BY author NOT LIKE 'ticker:%', author",
    tradeId,
  );
}

// What was known before an entry: julianday compares timestamps written in different formats.

/** The ticker's dossier as it was at `ts`, or `null`. */
export function dossierBefore(db: OfficeDb, ticker: string, ts: string): Record<string, any> | null {
  const row = db.get<{ document_json: string }>(
    "SELECT document_json FROM dossier_versions WHERE ticker = ? AND julianday(ts) <= julianday(?) " +
      "ORDER BY version DESC LIMIT 1",
    ticker, ts,
  );
  return row ? JSON.parse(row.document_json) : null;
}

/** The last messages of a cycle written by `ts`, oldest first. */
export function cycleMessagesBefore(db: OfficeDb, query: {
  cycleId: number;
  ts: string;
  limit?: number;
}): Pick<MessageRow, "id" | "author" | "ts" | "text">[] {
  return db.all<Pick<MessageRow, "id" | "author" | "ts" | "text">>(
    "SELECT id, author, ts, text FROM messages WHERE cycle_id = ? AND kind = 'original' " +
      "AND julianday(ts) <= julianday(?) ORDER BY id DESC LIMIT ?",
    query.cycleId, query.ts, query.limit ?? 40,
  ).reverse();
}

/** The latest news on a ticker already collected at `ts`; publication alone is not enough. */
export function newsBefore(db: OfficeDb, query: {
  ticker: string;
  ts: string;
  limit?: number;
}): { id: number; headline: string; published_at: string }[] {
  return db.all<{ id: number; headline: string; published_at: string }>(
    "SELECT id, headline, published_at FROM news WHERE EXISTS " +
      "(SELECT 1 FROM json_each(news.tickers_json) WHERE value = ?) " +
      "AND julianday(fetched_at) <= julianday(?) AND julianday(published_at) <= julianday(?) " +
      "ORDER BY julianday(published_at) DESC LIMIT ?",
    query.ticker, query.ts, query.ts, query.limit ?? 10,
  );
}
