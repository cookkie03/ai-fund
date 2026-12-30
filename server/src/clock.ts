/** Time: the injected clock and the one text format of stored timestamps. */

export type Clock = () => Date;

/** The clock of the computer. */
export const systemClock: Clock = () => new Date();

/** UTC text as stored in the database, for example `2026-12-30T14:05:09.120000Z`. */
export function toIso(date: Date): string {
  return date.toISOString().replace(/\.(\d{3})Z$/, (_, ms) => (ms === "000" ? "Z" : `.${ms}000Z`));
}

/** Reads a stored timestamp; one without a time zone, or unreadable, is an error. */
export function parseIso(text: string): Date {
  if (!/(Z|[+-]\d\d:?\d\d)$/.test(text)) throw new Error(`Timestamp without time zone: ${text}`);
  const date = new Date(text);
  if (Number.isNaN(date.getTime())) throw new Error(`Unreadable timestamp: ${text}`);
  return date;
}
