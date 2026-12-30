/** Ticker state, dossiers and proposals, watchlist and chart annotations. */
import { logger } from "../../log.ts";
import type { Param, Row } from "../../storage/database.ts";
import { getTickerState, listWatchlist, parseStateJson } from "../../storage/office/tickers.ts";
import { currentPrice, latestSnapshot, parseTs } from "../portfolio.ts";
import type { ReadContext } from "../types.ts";
import { portfolio } from "./portfolio.ts";
import { runningSettings } from "./settings.ts";

const log = logger("runtime.reads.tickers");
const DAY_MS = 86_400_000;

/** The requested number of rows, kept between 1 and `max`. */
const capped = (limit: number, max: number) => Math.max(1, Math.min(limit, max));

/** The stored state of a ticker, or null; an unreadable one is an error. */
export function tickerState(context: ReadContext, args: { ticker: string }) {
  return parseStateJson(getTickerState(context.db, args.ticker.toUpperCase().trim()));
}

/** The versions of a dossier, newest first, with the sections each one changed. */
export function dossierHistory(context: ReadContext, args: { ticker: string; limit?: number }) {
  return context.db.all(
    "SELECT version, ts, author, sections_json FROM dossier_versions WHERE ticker = ? ORDER BY version DESC LIMIT ?",
    args.ticker.toUpperCase().trim(), capped(args.limit ?? 50, 500),
  ).map((row) => ({
    version: row.version, ts: row.ts, author: row.author, sections_changed: JSON.parse(row.sections_json),
  }));
}

/** One stored version of a dossier, or null. */
export function dossierVersion(context: ReadContext, args: { ticker: string; version: number }) {
  const row = context.db.get(
    "SELECT document_json FROM dossier_versions WHERE ticker = ? AND version = ?",
    args.ticker.toUpperCase().trim(), args.version,
  );
  return row ? JSON.parse(row.document_json) : null;
}

/** Proposals, newest first. */
export function proposals(
  context: ReadContext,
  args: { status?: string | null; ticker?: string | null; limit?: number } = {},
) {
  const clauses: string[] = [];
  const params: Param[] = [];
  if (args.status) {
    clauses.push("status = ?");
    params.push(args.status);
  }
  if (args.ticker) {
    clauses.push("ticker = ?");
    params.push(args.ticker.toUpperCase().trim());
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  params.push(capped(args.limit ?? 50, 500));
  return context.db.all(`SELECT * FROM proposals ${where} ORDER BY id DESC LIMIT ?`, ...params)
    .map((row) => (row.status === "processing" ? { ...row, status: "accepted" } : row));
}

/** Marks the active desk notes that are older than their threshold as stale. */
function markStale(desks: Row[], thresholds: Record<string, number>, now: Date): void {
  for (const desk of desks) {
    if (desk.status !== "active") continue;
    const reference = typeof desk.reference_date === "string" ? parseTs(desk.reference_date) : null;
    const days = thresholds[desk.section] ?? thresholds.default ?? 30;
    // Without a readable date nobody can tell how old it is: stale.
    if (!reference) log.warning(`Dossier desk without a readable date: ${String(desk.reference_date)}`);
    if (!reference || now.getTime() - reference.getTime() > days * DAY_MS) desk.status = "stale";
  }
}

/** The newest dossier of a ticker with its identity and position, or null when there is none. */
export function dossier(context: ReadContext, args: { ticker: string }) {
  const ticker = args.ticker.toUpperCase().trim();
  const { db } = context;
  const row = db.get(
    "SELECT document_json FROM dossier_versions WHERE ticker = ? ORDER BY version DESC LIMIT 1", ticker,
  );
  if (!row) return null;
  const document = JSON.parse(row.document_json);
  const desks: Row[] = document.desks ?? [];
  markStale(desks, runningSettings(context).dossier_stale_days, context.clock());
  const security = db.get("SELECT name, sector, industry FROM securities WHERE symbol = ?", ticker);
  const snapshot = portfolio(context);
  const position = snapshot?.positions.find((item) => String(item.symbol ?? "").toUpperCase() === ticker);
  const equity = snapshot?.equity ?? 0;
  const cash = snapshot?.cash ?? null;
  const price = currentPrice(db, ticker); // the same price source as the Portfolio page
  const value = position?.market_value;
  return {
    ticker,
    version: document.version,
    updated_ts: document.updated_ts,
    updated_by: document.updated_by,
    status: document.status ?? "idle",
    identity: {
      name: security?.name ?? null,
      sector: security?.sector ?? null,
      industry: security?.industry ?? null,
      market_cap: null,
      currency: null,
      current_price: price,
      as_of: price === null ? null : latestSnapshot(db)?.ts ?? null,
    },
    portfolio: {
      invested: Boolean(position),
      qty: position ? position.qty ?? position.quantity ?? null : null,
      position_weight: value != null && equity ? Number(value) / equity : null,
      avg_entry_price: position ? position.avg_entry_price ?? position.average_entry_price ?? null : null,
      unrealized_pnl: position?.unrealized_pl ?? null,
      sector_exposure: null,
      cash_fraction: cash !== null && equity ? cash / equity : null,
    },
    desks,
    thesis: document.thesis ?? null,
    proposal: document.proposal ?? null,
    risk: document.risk ?? null,
    decisions: document.decisions ?? [],
    lessons: document.lessons ?? [],
    notes: document.notes ?? [],
    stale_count: desks.filter((desk) => desk.status === "stale").length,
  };
}

/** One summary line per dossier, the most recently written first. */
export function dossiers(context: ReadContext, args: { limit?: number } = {}) {
  const rows = context.db.all(
    "SELECT ticker, MAX(version) FROM dossier_versions GROUP BY ticker ORDER BY MAX(ts) DESC LIMIT ?",
    capped(args.limit ?? 50, 500),
  );
  return rows.flatMap(({ ticker }) => {
    const found = dossier(context, { ticker });
    if (!found) return [];
    return [{
      ticker,
      status: found.status,
      direction: found.thesis?.direction ?? null,
      conviction: found.thesis?.conviction ?? null,
      proposal_status: found.proposal?.status ?? null,
      updated_ts: found.updated_ts,
      stale_count: found.stale_count,
      invested: found.portfolio.invested,
    }];
  });
}

/** The watched tickers in alphabetical order. */
export function watchlist(context: ReadContext) {
  return listWatchlist(context.db).map(({ ticker, added_by, added_ts, note }) => ({ ticker, added_by, added_ts, note }));
}

/** Recent additions and removals, with who made them and why. */
export function watchlistActivity(context: ReadContext, args: { limit?: number } = {}) {
  return context.db.all(
    "SELECT id, ts, type, actor, subject, payload FROM events " +
      "WHERE type IN ('watchlist.added', 'watchlist.removed', 'watchlist.changed') ORDER BY id DESC LIMIT ?",
    capped(args.limit ?? 50, 200),
  ).map((row) => {
    let payload: Row = {};
    try {
      payload = row.payload ? JSON.parse(row.payload) : {};
    } catch (error) {
      log.warning(`Event ${row.id}: payload unreadable`, error); // the row itself still says what happened
    }
    return {
      id: row.id,
      ts: row.ts,
      action: payload.action || (row.type === "watchlist.removed" ? "remove" : "add"),
      ticker: payload.ticker || (row.subject?.includes(":") ? row.subject.slice(row.subject.indexOf(":") + 1) : null),
      reason: payload.reason || payload.note || null,
      actor: row.actor,
    };
  });
}

/** The chart drawings of a ticker; `include_struck` adds the crossed-out ones. */
export function annotations(context: ReadContext, args: { ticker: string; include_struck?: boolean }) {
  return context.db.all(
    "SELECT * FROM chart_annotations WHERE ticker = ? AND (? OR status = 'active') ORDER BY created_at, id",
    args.ticker.trim().toUpperCase(), Boolean(args.include_struck),
  ).map(({ drawing_json, ...row }) => ({ ...row, drawing: JSON.parse(drawing_json) }));
}
