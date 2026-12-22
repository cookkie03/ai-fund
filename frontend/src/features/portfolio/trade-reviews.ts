import { useQuery } from "@tanstack/react-query"
import { arr, guarded, num, str, type ContractRead, type Row } from "@/lib/runtime/contract-read"
import type { RuntimeClient } from "@/lib/runtime/client"
import { useRuntime } from "@/lib/runtime/provider"

export type DecisionQuality = "good" | "mixed" | "poor"

/** One stored review. `not_assessable` is written by the Runtime when too little was recorded. */
export type TradeReview = { author: string; version: number; ts: string; decision_quality: DecisionQuality | "not_assessable"; reasoning: string; lesson: string | null }

/** `GET /v1/read/trade_reviews?trade_id=`. A null number was not recorded. */
export type TradeReviewsRead = {
  trade_id: number
  ticker: string
  opened_ts: string
  closed_ts: string
  entry_price: number | null
  exit_price: number | null
  exit_reason: string | null
  pnl: number | null
  multiple_of_initial_risk: number | null
  days: number | null
  agent_reason: string | null
  portfolio_manager_reason: string | null
  agent_review_expected: boolean
  /** Every version, the ticker agent's first, the newest first for each author. */
  reviews: TradeReview[]
}

const quality = (v: unknown): TradeReview["decision_quality"] => (v === "good" || v === "mixed" || v === "poor" ? v : "not_assessable")

function fetchTradeReviews(client: RuntimeClient, id: number): Promise<ContractRead<TradeReviewsRead>> {
  return guarded("trade_reviews", async () => {
    const r = await client.read<Row | null>("trade_reviews", { trade_id: id })
    if (!r) return null
    return {
      trade_id: num(r.trade_id) ?? id,
      ticker: str(r.ticker) ?? "",
      opened_ts: str(r.opened_ts) ?? "",
      closed_ts: str(r.closed_ts) ?? "",
      entry_price: num(r.entry_price),
      exit_price: num(r.exit_price),
      exit_reason: str(r.exit_reason),
      pnl: num(r.pnl),
      multiple_of_initial_risk: num(r.multiple_of_initial_risk),
      days: num(r.days),
      agent_reason: str(r.agent_reason),
      portfolio_manager_reason: str(r.portfolio_manager_reason),
      agent_review_expected: r.agent_review_expected === true,
      reviews: arr(r.reviews).map((v) => ({ author: str(v.author) ?? "", version: num(v.version) ?? 1, ts: str(v.ts) ?? "", decision_quality: quality(v.decision_quality), reasoning: str(v.reasoning) ?? "", lesson: str(v.lesson) })),
    }
  })
}

/** Facts and reviews of one closed trade; a new review refreshes it through the live events. */
export function useTradeReviews(tradeId: number | null) {
  const { client, target } = useRuntime()
  return useQuery({ queryKey: ["pf", "trade_reviews", target.id, tradeId], queryFn: () => fetchTradeReviews(client, tradeId!), enabled: tradeId !== null })
}
