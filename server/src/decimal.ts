/** Exact decimal numbers for prices, quantities and risk: same precision and rounding everywhere. */
import { Decimal } from "decimal.js";

// 28 digits, half to even: the arithmetic the stored drafts were computed with.
Decimal.set({ precision: 28, rounding: Decimal.ROUND_HALF_EVEN, toExpNeg: -30, toExpPos: 30 });

export { Decimal };

/** Reads a number that must exist; anything unreadable is an error, never zero. */
export function dec(value: Decimal.Value): Decimal {
  const number = new Decimal(value);
  if (!number.isFinite()) throw new Error(`Not a finite number: ${value}`);
  return number;
}
