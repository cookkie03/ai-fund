/** Deterministic trailing stop logic. */
import { Decimal, dec } from "../decimal.ts";
import { roundToCents } from "./order-draft.ts";

export const DEFAULT_K_TRAIL_ACT = dec("1.5");
export const DEFAULT_K_TRAIL = dec("1.0");

const ZERO = dec(0);

/** State of a tracking or active trailing stop. */
export type TrailingState = {
  entry: Decimal;
  atr: Decimal;
  kTrailAct: Decimal;
  kTrail: Decimal;
  active: boolean;
  highest: Decimal;
  stop: Decimal;
};

export type TrailingResult = { state: TrailingState; stopChanged: boolean };

/** Check a state before using it; returns it unchanged. */
export function trailingState(state: TrailingState): TrailingState {
  // Written as "not greater than zero" so that NaN is refused too.
  if (!state.entry.gt(ZERO)) throw new Error("entry must be positive");
  if (!state.atr.gt(ZERO)) throw new Error("atr must be positive");
  if (!state.kTrailAct.gt(ZERO)) throw new Error("k_trail_act must be positive");
  if (!state.kTrail.gt(ZERO)) throw new Error("k_trail must be positive");
  return state;
}

/**
 * The state after a new price; `atrAtEntry` overrides the ATR of the state.
 * Once price reaches entry + kTrailAct·ATR the stop goes to break-even, then follows highest - kTrail·ATR.
 */
export function nextTrailingStop(
  state: TrailingState,
  price: Decimal.Value,
  atrAtEntry?: Decimal.Value | null,
): TrailingResult {
  const current = dec(price);
  if (current.lte(ZERO)) throw new Error("price must be positive");
  const atr = atrAtEntry == null ? state.atr : dec(atrAtEntry);
  if (atr.lte(ZERO)) throw new Error("atr must be positive");

  const highest = Decimal.max(state.highest, current);
  const active = state.active || current.gte(state.entry.plus(state.kTrailAct.times(atr)));
  let stop = state.stop;
  if (active) {
    // Never below the current stop or the entry. In cents, the only prices the broker accepts:
    // database, cockpit and broker hold the same number.
    const target = highest.minus(state.kTrail.times(atr));
    stop = Decimal.max(state.stop, roundToCents(Decimal.max(state.entry, target)));
  }
  return {
    state: trailingState({ ...state, atr, active, highest, stop }),
    stopChanged: !stop.eq(state.stop),
  };
}
