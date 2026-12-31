/** What the demo commands change. It lasts until the page is reloaded. */
import type { ReadAnswer } from "../client.ts"
import { ago, DAY, HUMAN } from "./base.ts"

type Order = ReadAnswer<"orders">[number]
type Proposal = ReadAnswer<"proposals">[number]
type Action = ReadAnswer<"bridge_actions">[number]
type Message = ReadAnswer<"bridge_conversation">["messages"][number]
type Review = ReadAnswer<"trade_reviews">["reviews"][number]

/** The first watchlist: who added each ticker and why. */
const watched = ["NVDA", "AMD", "MSFT", "AVGO", "GOOGL", "JPM", "LLY", "COST"].map(
  (ticker, i): ReadAnswer<"watchlist">[number] => ({
    ticker,
    added_by: i < 4 ? "portfolio_manager" : HUMAN,
    added_ts: ago((3 + i * 2) * DAY),
    note: ticker === "AVGO" ? "Waiting for a pullback to the 50-day." : ticker === "GOOGL" ? "Antitrust ruling due next month." : "",
  }),
)

export const state = {
  halted: false,
  watchlist: watched,
  inboxRead: new Set<number>(),
  orders: new Map<number, Pick<Order, "status" | "approval_status">>(),
  proposals: new Map<number, Pick<Proposal, "status" | "decided_ts" | "decided_by" | "decision_reason">>(),
  actions: new Map<number, Pick<Action, "status" | "decided_ts" | "decided_by">>(),
  /** Messages typed in the Assistant during this visit, with the demo's replies. */
  messages: [] as Message[],
  briefingSeen: null as string | null,
  reviews: [] as (Review & { trade_id: number })[],
  /** Settings saved during this visit, by key. */
  settings: {} as Record<string, unknown>,
  settingsVersion: 4,
}

/** True when the agents follow this ticker. */
export const isWatched = (ticker: string | null) => state.watchlist.some((item) => item.ticker === ticker)
