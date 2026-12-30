/** The value of a JSON column: text is stored as it is, anything else is serialized. */

/** `value` as the text to store. */
export function jsonText(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}
