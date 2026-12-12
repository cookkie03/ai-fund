import { parseTs } from "@/lib/format";
import { orderFigures, RISK_LIMITS } from "@/lib/orders";
import { type RuntimeClient } from "@/lib/runtime/client";
import type { Order } from "@/lib/runtime/types";
import type {
  Allocation,
  BrokerOrder,
  PortfolioPosition,
  PortfolioSummary,
  PortfolioTrade,
  Sourced,
} from "./types";
import { exposed } from "@/lib/runtime/contract-read";
import { type Row, str, num, list, unavailable, type Base, base, DAY, tradingDay } from "./read-support";

// Adapters for the Portfolio reads. Each one asks the contract endpoint first; a 404 "Read endpoint not found"
// means the backend has not landed yet, and the adapter either rebuilds the value from real reads (`derived`,
// with a note naming the endpoint it stands in for) or says `unavailable`. Values the contract names but the
// real reads cannot give stay null: never a guess, never sample data.

// ---------- normalizers for contract rows (tolerate strings for numbers, never rename) ----------

function normPosition(r: Row): PortfolioPosition {
  return {
    ticker: str(r.ticker) ?? "?",
    side: str(r.side) ?? "long",
    qty: num(r.qty) ?? 0,
    avg_entry_price: num(r.avg_entry_price) ?? 0,
    current_price: num(r.current_price),
    market_value: num(r.market_value),
    weight: num(r.weight),
    unrealized_pnl: num(r.unrealized_pnl),
    unrealized_pnl_fraction: num(r.unrealized_pnl_fraction),
    stop_price: num(r.stop_price),
    target_price: num(r.target_price),
    open_risk: num(r.open_risk),
    open_risk_fraction: num(r.open_risk_fraction),
    sector: str(r.sector),
    opened_ts: str(r.opened_ts),
    days_held: num(r.days_held),
    trade_id: num(r.trade_id),
    proposed_by: str(r.proposed_by),
  };
}

export function normTrade(r: Row, entryOrders?: Map<number, Order>): PortfolioTrade {
  const entry = num(r.entry_price) ?? 0;
  const exit = num(r.exit_price);
  const qty = num(r.qty) ?? 0;
  const opened = str(r.opened_ts) ?? "";
  const closed = str(r.closed_ts);
  const closedOk = !!closed;
  const pnl = num(r.pnl) ?? (closedOk && exit !== null ? (exit - entry) * qty : null);
  let r_multiple = num(r.r_multiple);
  if (r_multiple === null && closedOk && exit !== null && entryOrders) {
    const o = entryOrders.get(num(r.entry_order_id) ?? -1);
    const stop = o ? orderFigures(o).stop : null;
    if (stop !== null && entry !== stop) r_multiple = (exit - entry) / (entry - stop);
  }
  const o = parseTs(opened);
  const c = parseTs(closed);
  return {
    id: num(r.id) ?? 0,
    ticker: str(r.ticker) ?? "?",
    entry_order_id: num(r.entry_order_id) ?? 0,
    exit_order_id: num(r.exit_order_id),
    entry_price: entry,
    exit_price: exit,
    qty,
    exit_reason: str(r.exit_reason),
    opened_ts: opened,
    closed_ts: closed,
    r_multiple,
    duration_s: num(r.duration_s) ?? (o !== null && c !== null ? Math.round((c - o) / 1000) : null),
    pnl,
    proposed_by: str(r.proposed_by),
  };
}

const sameTicker = (a: string | undefined, b: string) => (a ?? "").toUpperCase() === b.toUpperCase();

// ---------- 1. summary ----------

function deriveSummary(b: Base, halted: boolean): PortfolioSummary | null {
  const s = b.snapshot;
  if (!s) return null;
  const positions = s.positions ?? [];
  const invested = positions.reduce((acc, p) => acc + (num(p.market_value) ?? (num(p.qty) ?? 0) * (num(p.current_price) ?? 0)), 0);
  const unrealized = positions.reduce((acc, p) => acc + (num(p.unrealized_pl) ?? 0), 0);
  const snapMs = parseTs(s.ts) ?? Date.now();
  const today = tradingDay(snapMs);
  const prev = [...b.history].reverse().find((p) => {
    const t = parseTs(p.ts);
    return t !== null && tradingDay(t) < today;
  });
  const realizedToday = b.trades
    .filter((t) => t.closed_ts && tradingDay(parseTs(t.closed_ts) ?? 0) === today && t.exit_price !== null)
    .reduce((acc, t) => acc + ((t.exit_price ?? 0) - t.entry_price) * t.qty, 0);
  return {
    ts: s.ts,
    equity: s.equity,
    cash: s.cash,
    invested,
    cash_reserve_fraction: s.equity ? s.cash / s.equity : null,
    day_change: prev ? s.equity - prev.equity : null,
    day_change_fraction: prev && prev.equity ? s.equity / prev.equity - 1 : null,
    unrealized_pnl: unrealized,
    realized_pnl_today: realizedToday,
    positions_count: positions.length,
    snapshot_age_s: Math.max(0, Math.round((Date.now() - snapMs) / 1000)),
    halted,
  };
}

export function fetchSummary(client: RuntimeClient, halted: boolean): Promise<Sourced<PortfolioSummary | null>> {
  return exposed(
    async () => {
      const r = await client.read<Row | null>("portfolio_summary");
      // An account never synced comes back zeroed with ts null: that is "no snapshot", not $0.
      if (!r || r.ts === null || r.ts === undefined) return null;
      return {
        ts: str(r.ts) ?? "",
        equity: num(r.equity) ?? 0,
        cash: num(r.cash) ?? 0,
        invested: num(r.invested) ?? 0,
        cash_reserve_fraction: num(r.cash_reserve_fraction),
        day_change: num(r.day_change),
        day_change_fraction: num(r.day_change_fraction),
        unrealized_pnl: num(r.unrealized_pnl) ?? 0,
        realized_pnl_today: num(r.realized_pnl_today),
        positions_count: num(r.positions_count) ?? 0,
        snapshot_age_s: num(r.snapshot_age_s),
        halted: !!r.halted,
      };
    },
    async () => ({
      source: "derived",
      data: deriveSummary(await base(client, ["snapshot", "history", "trades"]), halted),
      note: "Summary rebuilt from portfolio, equity_history and trades: /v1/read/portfolio_summary is not exposed yet.",
    }),
  );
}

// ---------- 2. positions ----------

export function derivePositions(b: Base): PortfolioPosition[] {
  const s = b.snapshot;
  if (!s) return [];
  const ordersById = new Map(b.orders.map((o) => [o.id, o]));
  const now = Date.now();
  return (s.positions ?? []).map((p) => {
    const ticker = (p.symbol ?? p.ticker ?? "?").toUpperCase();
    const qty = num(p.qty) ?? 0;
    const avg = num(p.avg_entry_price) ?? 0;
    const px = num(p.current_price);
    const mv = num(p.market_value) ?? (px !== null ? px * qty : null);
    const upl = num(p.unrealized_pl) ?? (px !== null ? (px - avg) * qty : null);
    const trade = b.trades.find((t) => !t.closed_ts && sameTicker(t.ticker, ticker));
    const entry = trade ? ordersById.get(trade.entry_order_id) : undefined;
    const f = entry ? orderFigures(entry) : null;
    const stop = f?.stop ?? null;
    const risk = stop !== null && px !== null ? Math.max(0, (px - stop) * qty) : null;
    const opened = trade?.opened_ts ?? null;
    const openedMs = parseTs(opened);
    return {
      ticker,
      side: qty < 0 ? "short" : "long",
      qty,
      avg_entry_price: avg,
      current_price: px,
      market_value: mv,
      weight: mv !== null && s.equity ? mv / s.equity : null,
      unrealized_pnl: upl,
      unrealized_pnl_fraction: upl !== null && avg && qty ? upl / (avg * Math.abs(qty)) : null,
      stop_price: stop,
      target_price: f?.tp ?? null,
      open_risk: risk,
      open_risk_fraction: risk !== null && s.equity ? risk / s.equity : null,
      sector: null,
      opened_ts: opened,
      days_held: openedMs !== null ? Math.floor((now - openedMs) / DAY) : null,
      trade_id: trade?.id ?? null,
      proposed_by: null,
    };
  });
}

export function fetchPositions(client: RuntimeClient): Promise<Sourced<PortfolioPosition[]>> {
  return exposed(
    async () => list(await client.read<unknown>("positions"), "positions").map(normPosition),
    async () => ({
      source: "derived",
      data: derivePositions(await base(client, ["snapshot", "trades", "orders"])),
      note: "Positions from the broker; stop and target from the entry order. Sector and agent are unavailable until the Runtime exposes /v1/read/positions.",
    }),
  );
}

export function fetchBrokerOrders(client: RuntimeClient, limit = 50): Promise<Sourced<BrokerOrder[]>> {
  return exposed(
    async () =>
      list(await client.read<unknown>("broker_orders", { limit }), "orders").map((o) => ({
        id: str(o.id) ?? "",
        parent_id: str(o.parent_id),
        client_order_id: str(o.client_order_id) ?? "",
        symbol: str(o.symbol),
        side: str(o.side),
        order_type: str(o.order_type),
        status: str(o.status) ?? "",
        qty: num(o.qty),
        filled_qty: num(o.filled_qty),
        limit_price: num(o.limit_price),
        stop_price: num(o.stop_price),
        avg_fill_price: num(o.avg_fill_price),
        submitted_at: str(o.submitted_at),
        filled_at: str(o.filled_at),
        ours: o.ours === true,
      })),
    unavailable("broker_orders", "The broker order history"),
  );
}

// ---------- 3. allocation ----------

export function fetchAllocation(client: RuntimeClient): Promise<Sourced<Allocation>> {
  return exposed(
    async () => {
      const r = (await client.read<Row>("allocation")) ?? {};
      const cash = (r.cash ?? {}) as Row;
      return {
        by_sector: list(r.by_sector, "").map((x) => ({ sector: str(x.sector) ?? "Other", value: num(x.value) ?? 0, weight: num(x.weight) ?? 0, limit: num(x.limit) })),
        by_position: list(r.by_position, "").map((x) => ({ ticker: str(x.ticker) ?? "?", value: num(x.value) ?? 0, weight: num(x.weight) ?? 0, limit: num(x.limit) })),
        cash: { value: num(cash.value) ?? 0, weight: num(cash.weight) ?? 0, min_reserve: num(cash.min_reserve) },
      };
    },
    async () => {
      const b = await base(client, ["snapshot", "trades", "orders"]);
      const s = b.snapshot;
      const positions = derivePositions(b);
      return {
        source: "derived",
        data: {
          by_sector: [],
          by_position: positions
            .filter((p) => p.market_value !== null)
            .map((p) => ({ ticker: p.ticker, value: p.market_value ?? 0, weight: p.weight ?? 0, limit: RISK_LIMITS.positionPct / 100 }))
            .sort((x, y) => y.weight - x.weight),
          cash: { value: s?.cash ?? 0, weight: s && s.equity ? s.cash / s.equity : 0, min_reserve: RISK_LIMITS.cashReservePct / 100 },
        },
        note: "Weights from the broker positions, limits from the configuration defaults. Sectors arrive with /v1/read/allocation.",
      };
    },
  );
}

// ---------- 6. trades ----------

export async function fetchTrades(client: RuntimeClient): Promise<{ trades: PortfolioTrade[]; enriched: boolean }> {
  const [trades, orders] = await Promise.all([client.trades({ limit: 500 }), client.orders(undefined, 500).catch(() => [] as Order[])]);
  const byId = new Map(orders.map((o) => [o.id, o]));
  const raw = (trades ?? []) as unknown as Row[];
  const enriched = raw.some((t) => "r_multiple" in t || "proposed_by" in t);
  return { trades: raw.map((t) => normTrade(t, byId)), enriched };
}
