/** Deterministic order draft calculation and the content hash an approval is checked against. */
import { createHash } from "node:crypto";

import { Decimal, dec } from "../decimal.ts";

export const DEFAULT_K_STOP = dec("2.0");
export const DEFAULT_K_TP = dec("3.0");

const ZERO = dec(0);
const ONE = dec(1);
// Only to tell whether a quotient is exact: the product must not be rounded.
const Wide = Decimal.clone({ precision: 80 });

/** Raised when an order draft is not viable (e.g. calculated size is 0). */
export class DraftNotViable extends Error {
  override name = "DraftNotViable";
}

export type Side = "buy" | "sell";

/** A draft as stored in `draft_json`: every number is the text the hash is computed on. */
export type DraftText = {
  symbol: string;
  side: Side;
  entry: string;
  stop: string | null;
  take_profit: string | null;
  quantity: string;
  risk_reward: string | null;
  risk_amount: string | null;
  notional: string;
  /** ATR of the levels, reused by the trailing stop; not part of the hash because the broker never gets it. */
  atr?: string | null;
};

export type OrderDraft = {
  symbol: string;
  side: Side;
  /** The limit price of the entry. */
  entry: Decimal;
  stop: Decimal | null;
  takeProfit: Decimal | null;
  quantity: Decimal;
  riskReward: Decimal | null;
  riskAmount: Decimal | null;
  notional: Decimal;
  atr: Decimal | null;
  /** What to store: a Decimal forgets trailing zeros ("10.50"), this text keeps them. */
  text: DraftText;
};

export type OrderDraftInputs = {
  symbol: string;
  side: string;
  currentPrice: Decimal.Value;
  /** A text is kept as written in the stored draft. */
  atr: Decimal.Value;
  equity: Decimal.Value;
  riskFraction: Decimal.Value;
  kEntry?: Decimal.Value;
  kStop?: Decimal.Value;
  kTp?: Decimal.Value;
  /** Shares held, needed to sell. A text keeps its decimals ("50.0"), and so does the hash. */
  positionQuantity?: Decimal.Value | null;
  /** Notional cap (Risk Gate max position minus what is already held): the size is cut to fit it. */
  maxNotional?: Decimal.Value | null;
};

/** The entry distance, from 1.0 ATR at conviction 0 down to 0.2 at conviction 1. */
export function defaultKEntry(conviction: Decimal.Value): Decimal {
  const c = dec(conviction);
  if (c.lt(ZERO) || c.gt(ONE)) throw new Error(`conviction must be between 0 and 1, got ${conviction}`);
  return ONE.minus(dec("0.8").times(c));
}

/** Round a price to the cent: brokers reject sub-penny increments. */
export function roundToCents(value: Decimal.Value): Decimal {
  return dec(value).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
}

/** Rebuild a draft from its stored text, for example from `draft_json`. */
export function orderDraft(text: DraftText): OrderDraft {
  const optional = (value: string | null | undefined) => (value == null ? null : dec(value));
  return {
    symbol: text.symbol,
    side: text.side,
    entry: dec(text.entry),
    stop: optional(text.stop),
    takeProfit: optional(text.take_profit),
    quantity: dec(text.quantity),
    riskReward: optional(text.risk_reward),
    riskAmount: optional(text.risk_amount),
    notional: dec(text.notional),
    atr: optional(text.atr),
    text,
  };
}

/** sha256 over the canonical fields: the same value as the hashes already stored with the orders. */
export function draftHash(draft: OrderDraft): string {
  const text = draft.text;
  // Keys in alphabetical order, non-ASCII characters escaped: this exact text is what is hashed.
  const canonical = JSON.stringify({
    entry: text.entry,
    notional: text.notional,
    quantity: text.quantity,
    risk_amount: text.risk_amount,
    risk_reward: text.risk_reward,
    side: draft.side,
    stop: text.stop,
    symbol: draft.symbol,
    take_profit: text.take_profit,
  }).replace(/[\u007f-\uffff]/g, (char) => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0"));
  return createHash("sha256").update(canonical).digest("hex");
}

/** The stored text of the risk/reward: the shortest form if the division is exact, else all 28 digits. */
function quotientText(quotient: Decimal, dividend: Decimal, divisor: Decimal): string {
  const exact = new Wide(quotient).times(divisor).eq(dividend);
  return exact ? quotient.toFixed() : quotient.toPrecision(28);
}

/** A number as written by the caller, or its shortest form. */
function asWritten(value: Decimal.Value): string {
  return typeof value === "string" ? value : dec(value).toFixed();
}

/** A finite number: every comparison with NaN is false, so it would pass all the checks below. */
function finite(value: Decimal.Value, name: string): Decimal {
  const number = dec(value);
  if (!number.isFinite()) throw new Error(`${name} must be a finite number`);
  return number;
}

/** Construct a deterministic draft, prices rounded to the cent. */
export function buildOrderDraft(inputs: OrderDraftInputs): OrderDraft {
  const symbol = inputs.symbol.trim().toUpperCase();
  if (!symbol) throw new Error("symbol must not be empty");
  const side = inputs.side.trim().toLowerCase();
  if (side !== "buy" && side !== "sell") {
    throw new Error(`Invalid side: '${inputs.side}'. Must be 'buy' or 'sell'.`);
  }
  const price = finite(inputs.currentPrice, "current_price");
  if (price.lte(ZERO)) throw new Error("current_price must be positive");
  const atr = finite(inputs.atr, "atr");
  if (atr.lte(ZERO)) throw new Error("atr must be positive");
  const equity = finite(inputs.equity, "equity");
  if (equity.lte(ZERO)) throw new Error("equity must be positive");
  const riskFraction = finite(inputs.riskFraction, "risk_fraction");
  if (riskFraction.lte(ZERO) || riskFraction.gt(ONE)) throw new Error("risk_fraction must be in (0, 1]");
  const kEntry = finite(inputs.kEntry ?? ONE, "k_entry");
  if (kEntry.lt(ZERO)) throw new Error("k_entry must be non-negative");
  const kStop = finite(inputs.kStop ?? DEFAULT_K_STOP, "k_stop");
  if (kStop.lte(ZERO)) throw new Error("k_stop must be positive");
  const kTp = finite(inputs.kTp ?? DEFAULT_K_TP, "k_tp");
  if (kTp.lte(ZERO)) throw new Error("k_tp must be positive");
  const held = inputs.positionQuantity == null ? null : finite(inputs.positionQuantity, "position_quantity");
  if (held !== null && held.lt(ZERO)) throw new Error("position_quantity must not be negative");
  const maxNotional = inputs.maxNotional == null ? null : finite(inputs.maxNotional, "max_notional");

  if (side === "sell") {
    if (held === null || held.lte(ZERO)) {
      throw new Error("Cannot build sell order draft without an open position quantity");
    }
    const entry = roundToCents(price.plus(kEntry.times(atr)));
    const notional = held.times(entry);
    const quantityText = asWritten(inputs.positionQuantity!);
    // The notional has the decimals of the quantity plus the two of the price.
    const decimals = (quantityText.split(".")[1]?.length ?? 0) + 2;
    const text: DraftText = {
      symbol, side, entry: entry.toFixed(2), stop: null, take_profit: null, quantity: quantityText,
      risk_reward: null, risk_amount: null, notional: notional.toFixed(decimals), atr: null,
    };
    return {
      symbol, side, entry, stop: null, takeProfit: null, quantity: held, riskReward: null,
      riskAmount: null, notional, atr: null, text,
    };
  }

  const entry = roundToCents(price.minus(kEntry.times(atr)));
  if (entry.lte(ZERO)) throw new DraftNotViable(`Calculated entry price must be positive, got ${entry.toFixed(2)}`);
  const stop = roundToCents(entry.minus(kStop.times(atr)));
  if (stop.lte(ZERO)) throw new DraftNotViable(`Calculated stop price must be positive, got ${stop.toFixed(2)}`);
  if (stop.gte(entry)) {
    throw new DraftNotViable(`Stop ${stop.toFixed(2)} is not below entry ${entry.toFixed(2)} after rounding`);
  }
  const takeProfit = roundToCents(entry.plus(kTp.times(atr)));
  if (takeProfit.lte(entry)) {
    throw new DraftNotViable(
      `Take profit ${takeProfit.toFixed(2)} is not above entry ${entry.toFixed(2)} after rounding`,
    );
  }

  const riskPerShare = entry.minus(stop);
  const riskBudget = equity.times(riskFraction);
  let size = riskBudget.div(riskPerShare).floor();
  if (maxNotional !== null) size = Decimal.min(size, maxNotional.div(entry).floor());
  if (size.lte(ZERO)) {
    throw new DraftNotViable(`Order draft not viable: calculated size is ${size.toFixed(0)} (budget=${riskBudget})`);
  }

  const riskAmount = size.times(riskPerShare);
  const reward = takeProfit.minus(entry);
  const riskReward = reward.div(riskPerShare);
  const notional = size.times(entry);
  let text: DraftText | undefined;
  return {
    symbol, side, entry, stop, takeProfit, quantity: size, riskReward, riskAmount, notional, atr,
    // Written only when somebody reads it: the calibration builds many thousands of drafts and stores none.
    get text(): DraftText {
      return (text ??= {
        symbol, side, entry: entry.toFixed(2), stop: stop.toFixed(2), take_profit: takeProfit.toFixed(2),
        quantity: size.toFixed(0), risk_reward: quotientText(riskReward, reward, riskPerShare),
        risk_amount: riskAmount.toFixed(2), notional: notional.toFixed(2), atr: asWritten(inputs.atr),
      });
    },
  };
}

/** Decodes an order's stored `draft_json`: `{}` when absent, throws when malformed. */
export function parseDraftJson(raw: string | null | undefined): any {
  return raw ? JSON.parse(raw) : {};
}
