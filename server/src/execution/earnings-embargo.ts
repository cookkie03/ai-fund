/** Reads the next earnings date of a ticker for the Risk Gate's earnings embargo. */
import { z } from "zod";
import { logger } from "../log.ts";
import type { Day } from "../scheduling/tasks.ts";
import type { GateConditions, GateLimits } from "./risk-gate.ts";

const log = logger("execution.earnings-embargo");

/** Where earnings releases come from; rows carry `date` (ISO) and `stale` when a refresh failed. */
export type EarningsSource = { earningsDates: (symbol: string) => unknown };

const rowsSchema = z.array(z.looseObject({
  date: z.string().transform((text) => text.slice(0, 10)).pipe(z.iso.date()),
  stale: z.unknown().optional(),
}));

export type EarningsFields = Pick<GateConditions, "nextEarningsDate" | "earningsDateUnreadable">;

/**
 * The earnings part of the Risk Gate conditions. Three cases that must not be confused:
 * a date is known; the lookup failed (the gate then blocks the buy); it worked and there is no date
 * (the buy is allowed: an ETF has no earnings). Nothing is read when the embargo is off or no ticker is given.
 */
export async function earningsFields(
  source: EarningsSource,
  ticker: string | null,
  today: Day,
  limits: GateLimits,
): Promise<EarningsFields> {
  const none = { nextEarningsDate: null, earningsDateUnreadable: false };
  const unreadable = { nextEarningsDate: null, earningsDateUnreadable: true };
  if (limits.earningsBlackoutTradingDays <= 0 || !ticker) return none;
  let rows: z.infer<typeof rowsSchema>;
  try {
    rows = rowsSchema.parse(await source.earningsDates(ticker));
  } catch (error) {
    log.error(`Earnings date of ${ticker} unreadable: the embargo blocks new buys`, error);
    return unreadable;
  }
  const upcoming = rows.map((row) => row.date).filter((day) => day >= today).sort();
  if (upcoming.length) return { nextEarningsDate: upcoming[0]!, earningsDateUnreadable: false };
  if (rows.some((row) => row.stale)) {
    log.error(`Earnings dates of ${ticker} could not be refreshed: the embargo blocks new buys`);
    return unreadable;
  }
  log.warning(`No earnings date known for ${ticker}: the embargo does not block a buy`);
  return none;
}
