/** The words and date formats of the news page. */
import { parseTs } from "@/lib/format";
import type { ReadAnswer } from "@/lib/runtime/client";

type UsageKind = ReadAnswer<"news_item">["usage_detail"][number]["kind"];
type SourceStatus = ReadAnswer<"news_sources">[number]["status"];
type Importance = NonNullable<ReadAnswer<"calendar">[number]["importance"]>;

const PROVIDER_LABEL: Record<string, string> = { alpaca: "Alpaca", rss: "RSS" };
/** The name of a news provider. */
export const providerLabel = (p: string) => PROVIDER_LABEL[p] ?? p;

export const SCOPE_LABEL = { all: "All", portfolio: "Portfolio", watchlist: "Watchlist" } as const;

export const USAGE_VERB: Record<UsageKind, string> = { read: "read it", cited: "cited it", forwarded: "received it from you" };

export const SOURCE_STATUS_LABEL: Record<SourceStatus, string> = { ok: "Active", error: "Error", unavailable: "Unavailable" };

export const IMPORTANCE_LABEL: Record<Importance, string> = { low: "Low", medium: "Medium", high: "High" };

const dayFmt = new Intl.DateTimeFormat("en-US", { weekday: "long", day: "numeric", month: "long" });
const timeFmt = new Intl.DateTimeFormat("en-US", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const fullFmt = new Intl.DateTimeFormat("en-US", { weekday: "short", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

/** "Today", "Yesterday", "Tomorrow" or "Tuesday, November 24". */
export function dayLabel(ts: string | null | undefined, now = Date.now()): string {
  const ms = parseTs(ts);
  if (ms === null) return "—";
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const diff = Math.round((d.getTime() - today.getTime()) / 86_400_000);
  if (diff === 0) return "Today";
  if (diff === -1) return "Yesterday";
  if (diff === 1) return "Tomorrow";
  const s = dayFmt.format(d);
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** The calendar day of a time, to group events. */
export const dayKey = (ts: string) => {
  const ms = parseTs(ts);
  return ms === null ? "" : new Date(ms).toDateString();
};

/** The hour and minute of a time. */
export const fmtClock = (ts: string | null | undefined) => {
  const ms = parseTs(ts);
  return ms === null ? "—" : timeFmt.format(new Date(ms));
};

/** The day, date and hour of a time. */
export const fmtFull = (ts: string | null | undefined) => {
  const ms = parseTs(ts);
  return ms === null ? "—" : fullFmt.format(new Date(ms));
};

/** Host of a link, for "Open on reuters.com". */
export function hostOf(url: string | null): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return null;
  }
}

/** Only http(s) links leave the cockpit. */
export const safeUrl = (url: string | null) => (url && /^https?:\/\//i.test(url) ? url : null);
