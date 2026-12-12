import { RISK_LIMITS } from "@/lib/orders";
import { RuntimeError, type RuntimeClient } from "@/lib/runtime/client";
import type { CommandResult } from "@/lib/runtime/types";
import type {
  ClosePositionPayload,
  ClosePreview,
  ExitPreview,
  GateOutcome,
  LimitUsage,
  ModifyExitPayload,
  RiskLimits,
  RiskLimitsChange,
  RiskLimitsRead,
  Sourced,
  UpdateRiskLimitsPayload,
} from "./types";
import { derivePositions } from "./api";
import { exposed } from "@/lib/runtime/contract-read";
import { type Row, str, num, list, unavailable, type Base, base } from "./read-support";

// Risk limits reads and the position/exit/limits commands with their Risk Gate previews.

// ---------- 7, 8. risk limits ----------

const DEFAULT_LIMITS: RiskLimits = {
  max_risk_per_trade_fraction: RISK_LIMITS.tradeRiskPct / 100,
  max_position_fraction: RISK_LIMITS.positionPct / 100,
  max_sector_fraction: RISK_LIMITS.sectorPct / 100,
  max_open_positions: RISK_LIMITS.maxPositions,
  min_cash_reserve_fraction: RISK_LIMITS.cashReservePct / 100,
  min_risk_reward_ratio: RISK_LIMITS.minRR,
  earnings_embargo_days: RISK_LIMITS.earningsEmbargoDays,
};

const statusOf = (current: number | null, threshold: number, min = false): LimitUsage["status"] => {
  if (current === null) return "ok";
  if (min) return current < threshold ? "breach" : current < threshold * 1.25 ? "near" : "ok";
  return current > threshold + 1e-9 ? "breach" : current >= threshold * 0.8 ? "near" : "ok";
};

function deriveUsage(b: Base, limits: RiskLimits): LimitUsage[] {
  const pos = derivePositions(b);
  const s = b.snapshot;
  const maxW = pos.reduce((m, p) => Math.max(m, p.weight ?? 0), 0);
  const maxR = pos.reduce((m, p) => Math.max(m, p.open_risk_fraction ?? 0), 0);
  const cash = s && s.equity ? s.cash / s.equity : null;
  const widest = pos.find((p) => (p.weight ?? 0) === maxW)?.ticker;
  const riskiest = pos.find((p) => (p.open_risk_fraction ?? 0) === maxR)?.ticker;
  return [
    { limit: "max_risk_per_trade_fraction", current: pos.length ? maxR : null, threshold: limits.max_risk_per_trade_fraction, status: statusOf(pos.length ? maxR : null, limits.max_risk_per_trade_fraction), detail: riskiest ? `Highest open risk: ${riskiest}` : null },
    { limit: "max_position_fraction", current: pos.length ? maxW : null, threshold: limits.max_position_fraction, status: statusOf(pos.length ? maxW : null, limits.max_position_fraction), detail: widest ? `Heaviest position: ${widest}` : null },
    { limit: "max_sector_fraction", current: null, threshold: limits.max_sector_fraction, status: "ok", detail: "Sectors are not exposed by the Runtime yet" },
    { limit: "max_open_positions", current: pos.length, threshold: limits.max_open_positions, status: statusOf(pos.length, limits.max_open_positions), detail: null },
    { limit: "min_cash_reserve_fraction", current: cash, threshold: limits.min_cash_reserve_fraction, status: statusOf(cash, limits.min_cash_reserve_fraction, true), detail: null },
    { limit: "min_risk_reward_ratio", current: null, threshold: limits.min_risk_reward_ratio, status: "ok", detail: "Checked by the Risk Gate on every order" },
    { limit: "earnings_embargo_days", current: null, threshold: limits.earnings_embargo_days, status: "ok", detail: "Checked by the Risk Gate on every order" },
  ];
}

export function fetchRiskLimits(client: RuntimeClient): Promise<Sourced<RiskLimitsRead>> {
  return exposed(
    async () => {
      const r = (await client.read<Row>("risk_limits")) ?? {};
      const limits = { ...DEFAULT_LIMITS };
      const rl = (r.limits ?? {}) as Row;
      for (const k of Object.keys(limits) as (keyof RiskLimits)[]) limits[k] = num(rl[k]) ?? limits[k];
      const bounds: RiskLimitsRead["bounds"] = {};
      for (const [k, v] of Object.entries((r.bounds ?? {}) as Record<string, Row>)) {
        const min = num(v?.min);
        const max = num(v?.max);
        if (min !== null && max !== null) bounds[k as keyof RiskLimits] = { min, max };
      }
      return {
        version: num(r.version) ?? 0,
        updated_ts: str(r.updated_ts),
        updated_by: str(r.updated_by),
        limits,
        bounds,
        usage: list(r.usage, "").map((u) => {
          const st = str(u.status);
          return { limit: str(u.limit) ?? "", current: num(u.current), threshold: num(u.threshold) ?? 0, status: st === "near" || st === "breach" ? st : "ok", detail: str(u.detail) };
        }),
      };
    },
    async () => {
      const b = await base(client, ["snapshot", "trades", "orders"]);
      return {
        source: "derived",
        data: { version: 0, updated_ts: null, updated_by: null, limits: DEFAULT_LIMITS, bounds: {}, usage: deriveUsage(b, DEFAULT_LIMITS) },
        note: "Limits from the configuration defaults (config/office.toml), usage from the positions. Reading and editing arrive with /v1/read/risk_limits and update_risk_limits.",
      };
    },
  );
}

export function fetchRiskHistory(client: RuntimeClient, limit = 50): Promise<Sourced<RiskLimitsChange[]>> {
  return exposed(
    async () =>
      list(await client.read<unknown>("risk_limits_history", { limit }), "history").map((r) => ({
        version: num(r.version) ?? 0,
        ts: str(r.ts) ?? "",
        actor: str(r.actor) ?? "",
        reason: str(r.reason) ?? "",
        before: (r.before ?? {}) as Partial<RiskLimits>,
        after: (r.after ?? {}) as Partial<RiskLimits>,
      })),
    unavailable("risk_limits_history", "The change history"),
  );
}

// ---------- commands ----------

/** The Runtime answers 404 "Command 'x' not found" for commands it does not have yet. */
export function isCommandMissing(err: unknown): boolean {
  return err instanceof RuntimeError && err.status === 404 && /command/i.test(err.message);
}

/** The Runtime's `risk_gate: {allowed, reasons}` from a dry run. */
function gateOf(v: unknown): GateOutcome | null {
  if (!v || typeof v !== "object") return null;
  const g = v as Row;
  return { ok: g.allowed !== false, reasons: Array.isArray(g.reasons) ? (g.reasons as unknown[]).map(String) : [] };
}

function normClosePreview(d: Row, fallbackTicker: string): ClosePreview {
  return {
    ticker: str(d.ticker) ?? fallbackTicker,
    qty: num(d.qty),
    remaining_qty: num(d.qty_remaining_after),
    est_price: num(d.reference_price),
    est_value: num(d.estimated_value),
    realized_pnl: num(d.estimated_realized_pnl),
    gate: gateOf(d.risk_gate),
  };
}

function normExitPreview(d: Row, fallbackTicker: string): ExitPreview {
  return {
    ticker: str(d.ticker) ?? fallbackTicker,
    qty: num(d.qty),
    stop_price_before: num(d.previous_stop_price),
    stop_price: num(d.stop_price),
    target_price_before: num(d.previous_target_price),
    target_price: num(d.target_price),
    open_risk_before: num(d.open_risk_before),
    open_risk: num(d.open_risk),
    open_risk_fraction: num(d.open_risk_fraction),
    gate: gateOf(d.risk_gate),
  };
}

export type CommandOutcome<T> = { ok: true; data: T; raw: CommandResult } | { ok: false; reasons: string[]; data: T | null };

async function run<T>(client: RuntimeClient, name: string, payload: object, norm: (d: Row) => T): Promise<CommandOutcome<T>> {
  // The three Portfolio commands are not in the typed CommandName union until the backend lands.
  const send = client.command.bind(client) as unknown as (n: string, p: object) => Promise<CommandResult>;
  const res = await send(name, payload);
  const data = res.data && typeof res.data === "object" ? norm(res.data as Row) : null;
  if (!res.ok) return { ok: false, reasons: res.reasons ?? [], data };
  return { ok: true, data: data as T, raw: res };
}

export const closePosition = (client: RuntimeClient, p: ClosePositionPayload) => run(client, "close_position", p, (d) => normClosePreview(d, p.ticker));
export const modifyExit = (client: RuntimeClient, p: ModifyExitPayload) => run(client, "modify_exit", p, (d) => normExitPreview(d, p.ticker));
export const updateRiskLimits = (client: RuntimeClient, p: UpdateRiskLimitsPayload) => run(client, "update_risk_limits", p, (d) => d);
