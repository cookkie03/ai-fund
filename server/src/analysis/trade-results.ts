/** How a closed trade went, calculated from its row: profit, multiple of the initial risk, duration. */
import type { Row } from "../storage/database.ts";
import { parseIso } from "../clock.ts";

/** Realized PnL of a closed trade (partials included); computed from the prices for earlier rows. */
export function tradePnl(trade: Row): number | null {
  if (trade.realized_pnl !== null && trade.realized_pnl !== undefined) return Number(trade.realized_pnl);
  if (trade.exit_price === null || trade.exit_price === undefined) return null;
  return (Number(trade.exit_price) - Number(trade.entry_price)) * Number(trade.qty);
}

/** True when the profit matches "win" or "loss"; `null` accepts all. An unknown profit is neither. */
export function hasResult(pnl: number | null, result: "win" | "loss" | null): boolean {
  if (result === null) return true;
  if (pnl === null) return false;
  return result === "win" ? pnl > 0 : pnl < 0;
}

/** PnL divided by the initial risk: -1.0 is a full loss at the first stop. */
export function tradeRMultiple(trade: Row, pnl: number | null): number | null {
  const stop = trade.initial_stop ?? null;
  if (pnl === null || stop === null) return null;
  const risk = (Number(trade.entry_price) - Number(stop)) * Number(trade.qty);
  return risk > 0 ? pnl / risk : null;
}

/** Days between entry and exit of a closed trade. */
export function tradeDays(trade: Row): number {
  const opened = parseIso(String(trade.opened_ts));
  const closed = parseIso(String(trade.closed_ts));
  return (closed.getTime() - opened.getTime()) / 86_400_000;
}

/**
 * Python `round(value, digits)`: half to even, decided on the exact binary value of the float.
 * `Number.toFixed` rounds ties up, so the digits are read from the exact expansion instead.
 */
export function roundHalfEven(value: number, digits: number): number {
  if (!Number.isFinite(value) || Math.abs(value) >= 1e21) return value;
  const [whole = "0", fraction = ""] = Math.abs(value).toFixed(100).split(".");
  const kept = BigInt(whole + fraction.slice(0, digits).padEnd(digits, "0"));
  const rest = fraction.slice(digits);
  const first = rest.charCodeAt(0) - 48;
  const restIsExactlyHalf = first === 5 && !/[1-9]/.test(rest.slice(1));
  const lastIsOdd = kept % 2n === 1n;
  const roundUp = first > 5 || (first === 5 && (!restIsExactlyHalf || lastIsOdd));
  const scaled = roundUp ? kept + 1n : kept;
  const result = Number(`${scaled}e-${digits}`);
  return value < 0 ? -result : result;
}

/** The result of a closed trade as shown to the agents; what is not known says "unknown". */
export function tradeFacts(trade: Row): Record<string, unknown> {
  const pnl = tradePnl(trade);
  const events = JSON.parse(String(trade.events_json)) as { stop_source?: string }[];
  // A placeholder stop (the real one was unreadable at entry) says nothing about the risk taken.
  const realStop = events.every((event) => event.stop_source !== "fallback");
  const multiple = realStop ? tradeRMultiple(trade, pnl) : null;
  return {
    entry_price: trade.entry_price,
    exit_price: trade.exit_price ?? "unknown",
    exit_reason: trade.exit_reason,
    pnl: pnl === null ? "unknown" : roundHalfEven(pnl, 2),
    multiple_of_initial_risk: multiple === null ? "unknown" : roundHalfEven(multiple, 2),
    days: roundHalfEven(tradeDays(trade), 1),
  };
}
