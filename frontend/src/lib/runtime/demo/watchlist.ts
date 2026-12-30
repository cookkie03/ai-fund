/** The tickers the invented agents follow and why. */
import { ago, DAY, HOUR, MIN, type DemoReads } from "./base.ts"
import { state } from "./state.ts"

/** One ticker added to or removed from the watchlist, some time ago. */
const change = (id: number, age: number, action: "add" | "remove", ticker: string, actor: string, reason: string) => ({
  id, ts: ago(age), action, ticker, reason, actor,
})

export const watchlistReads = {
  watchlist: () => state.watchlist,
  watchlist_activity: (q) => [
    change(12, 18 * MIN, "add", "COST", "portfolio_manager", "Defensive staples with steady membership renewals."),
    change(11, 2 * HOUR, "remove", "PYPL", "portfolio_manager", "Thesis invalidated: checkout share keeps shrinking."),
    change(10, 6 * HOUR, "add", "LLY", "fundamental_analyst", "Supply expansion should ease the weight-loss bottleneck."),
    change(9, 2 * DAY, "add", "JPM", "market_analyst", "Rates stay higher for longer; net interest income holds."),
    change(8, 3 * DAY, "add", "NVDA", "system:seed", "Starter watchlist"),
  ].slice(0, Number(q.limit ?? 50)),
} satisfies DemoReads
