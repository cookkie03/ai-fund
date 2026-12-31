/** The briefing: what changed since the operator last looked. */
import { roundHalfEven } from "../../analysis/trade-results.ts";
import { toIso } from "../../clock.ts";
import type { ProposalRow, TradeRow } from "../../storage/office/orders.ts";
import type { InboxRow, VersionRow } from "../../storage/office/versions.ts";
import type { DossierVersionRow } from "../../storage/office/tickers.ts";
import { getFlag } from "../../storage/office/tickers.ts";
import type { ReadContext } from "../types.ts";
import { floatText } from "./float-text.ts";
import { orders } from "./orders.ts";
import { portfolio, portfolioSummary } from "./portfolio.ts";

export type BriefingItem = {
  id: string;
  type:
    | "trade" | "order_pending" | "proposal_pending" | "proposal_decided" | "alert" | "halt" | "resume"
    | "dossier" | "agent_error" | "risk_limits";
  ts: string;
  title: string;
  detail: string | null;
  ticker: string | null;
  ref: { type: string; id: number | string } | null;
  severity: "info" | "attention" | "critical";
};

type BriefingTrade = Pick<
  TradeRow,
  "id" | "ticker" | "qty" | "entry_price" | "exit_price" | "realized_pnl" | "opened_ts" | "closed_ts"
>;
type InboxLine = Pick<InboxRow, "id" | "text" | "ts">;

/** The first 80 characters of a text. */
const head = (text: string) => Array.from(text).slice(0, 80).join("");
/** A reference to the thing an item talks about. */
const about = (type: string, id: number | string) => ({ type, id });

/** Value of the account and its change since `since`, or null without a snapshot. */
function portfolioSince(context: ReadContext, since: string) {
  const snapshot = portfolio(context);
  if (!snapshot) return null;
  const value = snapshot.equity;
  const before = context.db.get<{ equity: number }>(
    "SELECT equity FROM portfolio_snapshots WHERE ts <= ? ORDER BY ts DESC LIMIT 1", since,
  );
  let change: number;
  let base: number;
  if (before) {
    base = Number(before.equity);
    change = value - base;
  } else {
    const summary = portfolioSummary(context);
    change = summary.realized_pnl_today + summary.unrealized_pnl;
    base = value - change;
  }
  return {
    value: roundHalfEven(value, 2),
    change: roundHalfEven(change, 2),
    change_fraction: roundHalfEven(base > 0 ? change / base : 0, 4),
  };
}

/** A closed or open trade as a briefing item. */
const tradeItem = (row: BriefingTrade): BriefingItem => {
  const status = row.closed_ts === null ? "open" : "closed";
  const entry = row.entry_price ? floatText(row.entry_price) : "0";
  const pnl = row.realized_pnl === null ? "" : ` P&L: ${floatText(roundHalfEven(row.realized_pnl, 2))}`;
  return {
    id: `trade-${row.id}`,
    type: "trade",
    ts: row.closed_ts || row.opened_ts,
    title: `Trade ${row.ticker} ${status} (${floatText(row.qty)} @ ${entry})${pnl}`,
    detail: row.exit_price ? `Exit: ${floatText(row.exit_price)}` : null,
    ticker: row.ticker,
    ref: about("trade", row.id),
    severity: "info",
  };
};

/** An alert or error message as a briefing item. */
const inboxItem = (
  row: InboxLine, type: "alert" | "agent_error", label: string, severity: BriefingItem["severity"],
): BriefingItem => ({
  id: `${type.replace("_", "-")}-${row.id}`,
  type,
  ts: row.ts,
  title: `${label}: ${head(row.text)}`,
  detail: row.text,
  ticker: null,
  ref: null,
  severity,
});

/** The halt and resume events since `since`. */
function haltItems(context: ReadContext, since: string): BriefingItem[] {
  return context.db.all<{ id: number; payload: string; ts: string }>(
    "SELECT id, payload, ts FROM events WHERE type = 'halt.changed' AND ts >= ? ORDER BY id DESC LIMIT 50", since,
  ).flatMap((row): BriefingItem[] => {
    const payload = row.payload ? JSON.parse(row.payload) : {};
    const shared = { ts: row.ts, detail: payload.reason ?? null, ticker: null, ref: null };
    if (payload.status === "halted") {
      return [{ id: `halt-${row.id}`, type: "halt", title: "Trading Halt activated", severity: "critical", ...shared }];
    }
    if (payload.status === "resumed") {
      return [{ id: `resume-${row.id}`, type: "resume", title: "Trading resumed", severity: "info", ...shared }];
    }
    return [];
  });
}

/**
 * What changed since `since` (by default since it was marked as seen, else the last 24 hours). The summary is
 * the one already written for that moment: a read never calls a model.
 */
export function briefing(context: ReadContext, args: { since?: string | null } = {}) {
  const { db } = context;
  const now = context.clock();
  const since = args.since || getFlag(db, "last_seen_ts") || toIso(new Date(now.getTime() - 86_400_000));
  const trades = db.all<BriefingTrade>(
    "SELECT id, ticker, qty, entry_price, exit_price, realized_pnl, opened_ts, closed_ts FROM trades " +
      "WHERE opened_ts >= ? OR (closed_ts IS NOT NULL AND closed_ts >= ?) " +
      "ORDER BY COALESCE(closed_ts, opened_ts) DESC LIMIT 50",
    since, since,
  );
  const waiting = orders(context, { status: "pending", limit: 50 });
  const pending = db.all<Pick<ProposalRow, "id" | "ticker" | "direction" | "submitted_ts" | "reason">>(
    "SELECT id, ticker, direction, submitted_ts, reason FROM proposals " +
      "WHERE status = 'pending' ORDER BY id DESC LIMIT 50",
  );
  type Decided = Pick<ProposalRow, "id" | "ticker" | "status" | "decided_by" | "decision_reason"> &
    { decided_ts: string };
  const decided = db.all<Decided>(
    "SELECT id, ticker, status, decided_ts, decided_by, decision_reason FROM proposals " +
      "WHERE status IN ('accepted', 'rejected', 'deferred') AND decided_ts >= ? ORDER BY decided_ts DESC LIMIT 50",
    since,
  );
  /** The latest 50 inbox messages of one kind since the start date. */
  const inbox = (kind: string) =>
    db.all<InboxLine>(
      "SELECT id, text, ts FROM inbox WHERE kind = ? AND ts >= ? ORDER BY id DESC LIMIT 50", kind, since,
    );
  const alerts = inbox("alert");
  const errors = inbox("error");
  const dossiers = db.all<Pick<DossierVersionRow, "ticker" | "version" | "ts" | "author">>(
    "SELECT ticker, version, ts, author FROM dossier_versions WHERE ts >= ? ORDER BY ts DESC LIMIT 50", since,
  );
  const limits = db.all<Pick<VersionRow, "version" | "ts" | "actor" | "reason">>(
    "SELECT version, ts, actor, reason FROM risk_limits_versions WHERE ts >= ? ORDER BY version DESC LIMIT 50", since,
  );

  const items: BriefingItem[] = [
    ...trades.map(tradeItem),
    ...waiting.map((order): BriefingItem => ({
      id: `order-pending-${order.id}`,
      type: "order_pending",
      ts: order.created_ts,
      title: `Pending order: ${order.ticker} ${order.side} ${floatText(order.qty)}`,
      detail: order.limit_price ? `${order.order_type} limit ${floatText(order.limit_price)}` : order.order_type,
      ticker: order.ticker,
      ref: about("order", order.id),
      severity: "attention",
    })),
    ...pending.map((row): BriefingItem => ({
      id: `proposal-pending-${row.id}`,
      type: "proposal_pending",
      ts: row.submitted_ts,
      title: `Proposal pending: ${row.ticker} (${row.direction})`,
      detail: row.reason,
      ticker: row.ticker,
      ref: about("proposal", row.id),
      severity: "attention",
    })),
    ...decided.map((row): BriefingItem => ({
      id: `proposal-decided-${row.id}`,
      type: "proposal_decided",
      ts: row.decided_ts,
      title: `Proposal ${row.ticker} ${row.status} by ${row.decided_by || "PM"}`,
      detail: row.decision_reason || "No reason recorded",
      ticker: row.ticker,
      ref: about("proposal", row.id),
      severity: "info",
    })),
    ...alerts.map((row) => inboxItem(row, "alert", "Alert", "attention")),
    ...haltItems(context, since),
    ...dossiers.map((row): BriefingItem => ({
      id: `dossier-${row.ticker}-${row.version}`,
      type: "dossier",
      ts: row.ts,
      title: `Dossier ${row.ticker} updated (v${row.version})`,
      detail: `Updated by ${row.author}`,
      ticker: row.ticker,
      ref: about("ticker", row.ticker),
      severity: "info",
    })),
    ...errors.map((row) => inboxItem(row, "agent_error", "Error", "critical")),
    ...limits.map((row): BriefingItem => ({
      id: `risk-limits-${row.version}`,
      type: "risk_limits",
      ts: row.ts,
      title: `Risk limits v${row.version} modified by ${row.actor}`,
      detail: row.reason,
      ticker: null,
      ref: about("risk_limits", row.version),
      severity: "attention",
    })),
  ];
  items.sort((a, b) => (a.ts > b.ts ? -1 : a.ts < b.ts ? 1 : 0));
  const summary = db.get<{ value: string; updated_ts: string }>(
    "SELECT value, updated_ts FROM briefing_state WHERE key = ?", `summary:${since}`,
  );
  return {
    since,
    generated_ts: toIso(now),
    summary_text: summary?.value ?? null,
    summary_ts: summary?.updated_ts ?? null,
    portfolio: portfolioSince(context, since),
    counts: {
      trades: trades.length,
      orders_pending: waiting.length,
      proposals_pending: pending.length,
      proposals_decided: decided.length,
      alerts: alerts.length,
      agent_errors: errors.length,
    },
    items: items.slice(0, 50),
  };
}
