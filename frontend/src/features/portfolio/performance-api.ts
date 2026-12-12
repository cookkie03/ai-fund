import { parseTs } from "@/lib/format";
import { RuntimeError, type RuntimeClient } from "@/lib/runtime/client";
import type { Bar, EquityPoint } from "@/lib/runtime/types";
import type { Attribution, EquityPointDD, Insufficient, Performance, Period, Sourced } from "./types";
import { normTrade } from "./api";
import { exposed } from "@/lib/runtime/contract-read";
import { type Row, str, num, list, type Base, base, periodStart } from "./read-support";

// Portfolio performance reads: equity with drawdown, benchmark bars, performance and attribution.

// ---------- 9. equity history (with drawdown) ----------

function withDrawdown(points: EquityPoint[]): EquityPointDD[] {
  let peak = -Infinity;
  return points.map((p) => {
    const raw = (p as EquityPoint & { drawdown_fraction?: unknown }).drawdown_fraction;
    peak = Math.max(peak, p.equity);
    return { ts: p.ts, equity: p.equity, cash: p.cash, drawdown_fraction: num(raw) ?? (peak > 0 ? p.equity / peak - 1 : null) };
  });
}

export async function fetchEquity(client: RuntimeClient): Promise<EquityPointDD[]> {
  return withDrawdown((await client.equityHistory()) ?? []);
}

/** Daily SPY closes for the benchmark overlay; empty when the Runtime has no bars for it. */
export async function fetchBenchmarkBars(client: RuntimeClient, ticker = "SPY"): Promise<Bar[]> {
  try {
    return (await client.bars(ticker, "1d", 800)) ?? [];
  } catch (err) {
    if (err instanceof RuntimeError && !err.unreachable) return [];
    throw err;
  }
}

// ---------- 4. performance ----------

const MIN_POINTS = 2;
const MIN_TRADES = 5;
const RUNTIME_ONLY: [keyof Performance, string][] = [
  ["volatility_annualized", "Volatility"],
  ["sharpe", "Sharpe"],
  ["sortino", "Sortino"],
];

function derivePerformance(period: Period, b: Base, spy: Bar[]): Performance {
  const start = periodStart(period);
  const pts = withDrawdown(b.history).filter((p) => start === null || (parseTs(p.ts) ?? 0) >= start);
  const insufficient: Insufficient[] = [];
  const enough = pts.length >= MIN_POINTS;
  let maxDD: number | null = null;
  let curDD: number | null = null;
  if (enough) {
    let peak = -Infinity;
    maxDD = 0;
    for (const p of pts) {
      peak = Math.max(peak, p.equity);
      maxDD = Math.min(maxDD, p.equity / peak - 1);
    }
    curDD = pts[pts.length - 1].equity / peak - 1;
  } else {
    for (const m of ["return_fraction", "max_drawdown_fraction", "current_drawdown_fraction"])
      insufficient.push({ metric: m, reason: `Needs at least ${MIN_POINTS} equity points in the period.`, min_observations: MIN_POINTS });
  }
  for (const [m, label] of RUNTIME_ONLY) insufficient.push({ metric: m, reason: `${label} is computed by the Runtime: it arrives with /v1/read/performance.`, min_observations: null });

  const closed = b.trades
    .map((t) => normTrade(t as unknown as Row, new Map(b.orders.map((o) => [o.id, o]))))
    .filter((t) => t.closed_ts && t.pnl !== null && (start === null || (parseTs(t.closed_ts) ?? 0) >= start));
  const wins = closed.filter((t) => (t.pnl ?? 0) > 0);
  const losses = closed.filter((t) => (t.pnl ?? 0) < 0);
  const tradeStats = closed.length >= MIN_TRADES;
  if (!tradeStats) {
    for (const m of ["win_rate", "profit_factor", "expectancy", "expectancy_r"])
      insufficient.push({ metric: m, reason: `Needs at least ${MIN_TRADES} closed trades in the period (now ${closed.length}).`, min_observations: MIN_TRADES });
  }
  const rs = closed.map((t) => t.r_multiple).filter((r): r is number => r !== null);
  const sumWin = wins.reduce((a, t) => a + (t.pnl ?? 0), 0);
  const sumLoss = Math.abs(losses.reduce((a, t) => a + (t.pnl ?? 0), 0));

  let benchmark: Performance["benchmark"] = null;
  const spyIn = spy.filter((x) => start === null || x.time * 1000 >= start);
  if (spyIn.length >= MIN_POINTS) {
    benchmark = { ticker: "SPY", return_fraction: spyIn[spyIn.length - 1].close / spyIn[0].close - 1, beta: null, correlation: null };
  }
  const unrealized = (b.snapshot?.positions ?? []).reduce((a, p) => a + (num(p.unrealized_pl) ?? 0), 0);

  return {
    period,
    from: pts[0]?.ts ?? null,
    to: pts[pts.length - 1]?.ts ?? null,
    observations: pts.length,
    return_fraction: enough ? pts[pts.length - 1].equity / pts[0].equity - 1 : null,
    realized_pnl: closed.reduce((a, t) => a + (t.pnl ?? 0), 0),
    unrealized_pnl: b.snapshot ? unrealized : null,
    max_drawdown_fraction: maxDD,
    current_drawdown_fraction: curDD,
    volatility_annualized: null,
    sharpe: null,
    sortino: null,
    win_rate: tradeStats ? wins.length / closed.length : null,
    profit_factor: tradeStats && sumLoss > 0 ? sumWin / sumLoss : null,
    expectancy: tradeStats ? closed.reduce((a, t) => a + (t.pnl ?? 0), 0) / closed.length : null,
    expectancy_r: tradeStats && rs.length >= MIN_TRADES ? rs.reduce((a, r) => a + r, 0) / rs.length : null,
    trades_closed: closed.length,
    benchmark,
    insufficient,
  };
}

function normPerformance(r: Row, period: Period): Performance {
  const bm = r.benchmark as Row | null | undefined;
  return {
    period: (str(r.period) as Period) ?? period,
    from: str(r.from),
    to: str(r.to),
    observations: num(r.observations) ?? 0,
    return_fraction: num(r.return_fraction),
    realized_pnl: num(r.realized_pnl),
    unrealized_pnl: num(r.unrealized_pnl),
    max_drawdown_fraction: num(r.max_drawdown_fraction),
    current_drawdown_fraction: num(r.current_drawdown_fraction),
    volatility_annualized: num(r.volatility_annualized),
    sharpe: num(r.sharpe),
    sortino: num(r.sortino),
    win_rate: num(r.win_rate),
    profit_factor: num(r.profit_factor),
    expectancy: num(r.expectancy),
    expectancy_r: num(r.expectancy_r),
    trades_closed: num(r.trades_closed) ?? 0,
    benchmark: bm ? { ticker: str(bm.ticker) ?? "SPY", return_fraction: num(bm.return_fraction), beta: num(bm.beta), correlation: num(bm.correlation) } : null,
    insufficient: list(r.insufficient, "").map((x) => ({ metric: str(x.metric) ?? "", reason: str(x.reason) ?? "", min_observations: num(x.min_observations) })),
  };
}

export function fetchPerformance(client: RuntimeClient, period: Period): Promise<Sourced<Performance>> {
  return exposed(
    async () => normPerformance((await client.read<Row>("performance", { period, benchmark: "SPY" })) ?? {}, period),
    async () => {
      const [b, spy] = await Promise.all([base(client, ["snapshot", "history", "trades", "orders"]), fetchBenchmarkBars(client)]);
      return {
        source: "derived",
        data: derivePerformance(period, b, spy),
        note: "Return and drawdown from equity_history, statistics from closed trades. Volatility, Sharpe, Sortino, beta and correlation arrive with /v1/read/performance.",
      };
    },
  );
}

// ---------- 5. attribution ----------

export function fetchAttribution(client: RuntimeClient, period: Period): Promise<Sourced<Attribution>> {
  return exposed(
    async () => {
      const r = (await client.read<Row>("attribution", { period })) ?? {};
      return {
        by_position: list(r.by_position, "").map((x) => ({ ticker: str(x.ticker) ?? "?", pnl: num(x.pnl) ?? 0, contribution_fraction: num(x.contribution_fraction) ?? 0 })),
        by_sector: list(r.by_sector, "").map((x) => ({ sector: str(x.sector) ?? "Other", pnl: num(x.pnl) ?? 0, contribution_fraction: num(x.contribution_fraction) ?? 0 })),
        by_agent: list(r.by_agent, "").map((x) => ({ agent: str(x.agent) ?? "?", pnl: num(x.pnl) ?? 0, contribution_fraction: num(x.contribution_fraction) ?? 0, trades: num(x.trades) ?? 0 })),
      };
    },
    async () => {
      const b = await base(client, ["snapshot", "history", "trades"]);
      const start = periodStart(period);
      const startEquity = b.history.find((p) => start === null || (parseTs(p.ts) ?? 0) >= start)?.equity ?? b.snapshot?.equity ?? 0;
      const byTicker = new Map<string, number>();
      for (const t of b.trades) {
        if (!t.closed_ts || t.exit_price === null) continue;
        if (start !== null && (parseTs(t.closed_ts) ?? 0) < start) continue;
        byTicker.set(t.ticker, (byTicker.get(t.ticker) ?? 0) + (t.exit_price - t.entry_price) * t.qty);
      }
      for (const p of b.snapshot?.positions ?? []) {
        const tk = (p.symbol ?? p.ticker ?? "").toUpperCase();
        if (tk) byTicker.set(tk, (byTicker.get(tk) ?? 0) + (num(p.unrealized_pl) ?? 0));
      }
      return {
        source: "derived",
        data: {
          by_position: [...byTicker].map(([ticker, pnl]) => ({ ticker, pnl, contribution_fraction: startEquity ? pnl / startEquity : 0 })).sort((x, y) => y.pnl - x.pnl),
          by_sector: [],
          by_agent: [],
        },
        note: "Contribution per position from closed trades and open PnL. Sector and proposing agent arrive with /v1/read/attribution.",
      };
    },
  );
}
