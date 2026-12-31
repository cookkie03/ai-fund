/** A float written in a sentence the way the texts of the cockpit have always shown it: `10` is "10.0". */
export function floatText(value: number): string {
  return Number.isInteger(value) && Math.abs(value) < 1e16 ? value.toFixed(1) : String(value);
}
