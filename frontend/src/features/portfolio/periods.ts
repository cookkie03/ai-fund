/** The time periods of the portfolio curve: their names and how much of the history each one shows. */
const DAY = 86_400_000
const CHART_POINTS = 500

export const PERIODS = ["1D", "1W", "1M", "3M", "6M", "YTD", "1Y", "5Y", "ALL"] as const
export type Period = (typeof PERIODS)[number]

export const PERIOD_LABEL: Record<Period, string> = { "1D": "1D", "1W": "1W", "1M": "1M", "3M": "3M", "6M": "6M", YTD: "YTD", "1Y": "1Y", "5Y": "5Y", ALL: "All" }
/** The words after a change, for example "+2% this week". */
export const SINCE: Record<Period, string> = { "1D": "today", "1W": "this week", "1M": "this month", "3M": "in 3 months", "6M": "in 6 months", YTD: "this year", "1Y": "in a year", "5Y": "in 5 years", ALL: "since inception" }
const SPAN: Record<Period, number> = { "1D": DAY, "1W": 7 * DAY, "1M": 30 * DAY, "3M": 91 * DAY, "6M": 182 * DAY, YTD: 0, "1Y": 365 * DAY, "5Y": 1826 * DAY, ALL: Infinity }

/** The points of the period, counted back from the last one; never fewer than the last two, so a line can be drawn. */
export function inPeriod<T extends { t: number }>(points: T[], period: Period): T[] {
  const end = points.at(-1)?.t
  if (end === undefined) return []
  const start = period === "YTD" ? new Date(new Date(end).getFullYear(), 0, 1).getTime() : end - SPAN[period]
  const inside = points.filter((point) => point.t >= start)
  return inside.length >= 2 ? inside : points.slice(-2)
}

/** The last value of each of 500 equal stretches of time: a month holds tens of thousands of snapshots, too many to draw. */
export function thinOut<T extends { t: number }>(points: T[]): T[] {
  if (points.length <= CHART_POINTS) return points
  const start = points[0].t
  const step = (points[points.length - 1].t - start) / CHART_POINTS
  /** The number of the stretch a point falls in. */
  const slot = (point: T) => Math.floor((point.t - start) / step)
  return points.filter((point, i) => i === 0 || i === points.length - 1 || slot(point) !== slot(points[i + 1]))
}
