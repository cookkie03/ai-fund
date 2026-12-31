/** A number formatter with this many decimals (at least `min`, at most `max`). */
const nf = (min: number, max = min) =>
  new Intl.NumberFormat("en-US", { minimumFractionDigits: min, maximumFractionDigits: max, useGrouping: "always" });

const price2 = nf(2);
const int0 = nf(0);

/** The value as a number, or null when it is empty or not one. */
export function toNum(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

/** A price with two decimals, for example "1,234.50". */
export const fmtPrice = (v: unknown) => {
  const n = toNum(v);
  return n === null ? "—" : price2.format(n);
};

/** A quantity of shares, with decimals only when it has them. */
export const fmtQty = (v: unknown) => {
  const n = toNum(v);
  return n === null ? "—" : Number.isInteger(n) ? int0.format(n) : nf(0, 4).format(n);
};

/** An amount in dollars; `sign` also writes the plus. */
export const fmtMoney = (v: unknown, opts: { sign?: boolean; decimals?: number } = {}) => {
  const n = toNum(v);
  if (n === null) return "—";
  const d = opts.decimals ?? 2;
  const s = nf(d).format(Math.abs(n));
  const sign = n < 0 ? "−" : opts.sign && n > 0 ? "+" : "";
  return `${sign}$${s}`;
};

/** A change with its sign, for example "+1.20". */
export const fmtSigned = (v: unknown) => {
  const n = toNum(v);
  if (n === null) return "—";
  return `${n < 0 ? "−" : n > 0 ? "+" : ""}${price2.format(Math.abs(n))}`;
};

/** A big count in short form, for example "1.25 M". */
export const fmtVolume = (v: unknown) => {
  const n = toNum(v);
  if (n === null) return "—";
  if (n >= 1e9) return `${nf(2).format(n / 1e9)} B`;
  if (n >= 1e6) return `${nf(2).format(n / 1e6)} M`;
  if (n >= 1e3) return `${nf(1).format(n / 1e3)} K`;
  return int0.format(n);
};

/** A time (text, seconds or milliseconds) as milliseconds, or null. */
export function parseTs(ts: string | number | null | undefined): number | null {
  if (ts === null || ts === undefined) return null;
  if (typeof ts === "number") return ts < 1e12 ? ts * 1000 : ts;
  const ms = Date.parse(ts);
  return Number.isFinite(ms) ? ms : null;
}

/** "now", "45 s", "12 min", "3 h", "2 d" */
export function fmtAge(ms: number | null, now = Date.now()): string {
  if (ms === null) return "—";
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 5) return "now";
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} h`;
  return `${Math.floor(h / 24)} d`;
}

/** Time until a future moment: "in 23 h", "in 5 min"; a past or present moment is "due". */
export function fmtUntil(ms: number | null, now = Date.now()): string {
  if (ms === null) return "—";
  const s = Math.round((ms - now) / 1000);
  if (s <= 5) return "due";
  if (s < 60) return `in ${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `in ${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return `in ${h} h`;
  return `in ${Math.floor(h / 24)} d`;
}

const dtf = new Intl.DateTimeFormat("en-US", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const tf = new Intl.DateTimeFormat("en-US", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const df = new Intl.DateTimeFormat("en-US", { day: "2-digit", month: "short" });

/** The time of day for today, otherwise the day and the time. */
export function fmtWhen(ts: string | number | null | undefined, now = Date.now()): string {
  const ms = parseTs(ts);
  if (ms === null) return "—";
  const d = new Date(ms);
  if (d.toDateString() === new Date(now).toDateString()) return tf.format(d);
  return dtf.format(d);
}

/** The day and month, for example "30 Dec". */
export const fmtDay = (ts: string | number | null | undefined) => {
  const ms = parseTs(ts);
  return ms === null ? "—" : df.format(new Date(ms));
};

/** The day, month and time. */
export const fmtDateTime = (ts: string | number | null | undefined) => {
  const ms = parseTs(ts);
  return ms === null ? "—" : dtf.format(new Date(ms));
};

/** A listed symbol: a letter, then up to six letters, digits or dots (BRK.B). */
export const isSymbol = (s: string) => /^[A-Z][A-Z0-9.]{0,6}$/.test(s);
