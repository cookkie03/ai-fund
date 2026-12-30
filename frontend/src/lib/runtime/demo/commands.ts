/** What the demo does when a page sends a command: it changes the invented data, and nothing else. */
import { ago, HUMAN, type DemoCommands } from "./base.ts"
import { actions } from "./assistant.ts"
import { state } from "./state.ts"

/** The answer of a command that was carried out. */
const done = <T>(data: T) => ({ ok: true as const, data, reasons: [] })

/** The reply the Assistant always gives in the demo. */
const REPLY = "This is a static demo: I reply from the synthetic dataset. Portfolio, orders and proposals are examples and no operation is sent to a broker."

let messageId = 500

/** Marks the Assistant's action for a command as settled, if it was still waiting. */
function settle(command: string, key: string, value: number, status: "executed" | "dismissed") {
  for (const action of actions()) {
    if (action.command === command && action.payload[key] === value && action.status === "pending") {
      state.actions.set(action.id, { status, decided_ts: ago(0), decided_by: HUMAN })
    }
  }
}

/** Approves an order: it is filled at once. */
function approveOrder(id: number) {
  state.orders.set(id, { status: "filled", approval_status: "approved" })
  settle("approve_order", "order_id", id, "executed")
  return done({ order_id: id, status: "filled", reasons: [] })
}

const STATUSES = { accept: "accepted", reject: "rejected", defer: "deferred", ask: "asked" } as const

/** Records your decision on a proposal. */
function decideProposal(id: number, verdict: keyof typeof STATUSES, reason: string) {
  const status = STATUSES[verdict]
  state.proposals.set(id, { status, decided_ts: ago(0), decided_by: HUMAN, decision_reason: reason })
  settle("decide_proposal", "proposal_id", id, status === "accepted" ? "executed" : "dismissed")
  return done({ id, status })
}

export const demoCommands = {
  halt: (input) => {
    state.halted = true
    return done({ halted: true, cancel_open: input.cancel_open ?? true })
  },
  resume: () => {
    state.halted = false
    return done({ halted: false })
  },
  mark_inbox_read: ({ item_id }) => {
    state.inboxRead.add(item_id)
    return done({ item_id })
  },
  mark_briefing_seen: ({ ts }) => {
    state.briefingSeen = ts ?? ago(0)
    return done({ since: state.briefingSeen })
  },
  add_watchlist: ({ ticker, note }) => {
    const name = ticker.toUpperCase()
    if (!state.watchlist.some((w) => w.ticker === name)) {
      state.watchlist.push({ ticker: name, added_by: HUMAN, added_ts: ago(0), note: note ?? "" })
    }
    return done({ ticker: name })
  },
  remove_watchlist: ({ ticker }) => {
    const name = ticker.toUpperCase()
    state.watchlist = state.watchlist.filter((w) => w.ticker !== name)
    return done({ ticker: name })
  },
  approve_order: ({ order_id }) => approveOrder(order_id),
  reject_order: ({ order_id }) => {
    state.orders.set(order_id, { status: "rejected", approval_status: "rejected" })
    return done({ order_id, status: "rejected", reasons: [] })
  },
  decide_proposal: ({ proposal_id, action, reason }) => decideProposal(proposal_id, action, reason),
  review_trade: ({ trade_id, decision_quality, reasoning, lesson }) => {
    const version = state.reviews.filter((r) => r.trade_id === trade_id).length + 1
    state.reviews.unshift({ trade_id, author: HUMAN, version, ts: ago(0), decision_quality, reasoning, lesson: lesson ?? null })
    return done({ trade_id, version })
  },
  update_settings: ({ changes, dry_run }) => {
    if (dry_run) {
      return done({
        changes: Object.entries(changes).map(([key, value]) => ({ key, old: null, new: value, apply: "live" as const, ok: true as const, reason: null })),
        warnings: [],
      })
    }
    Object.assign(state.settings, changes)
    state.settingsVersion += 1
    return done({ version: state.settingsVersion, updated_ts: ago(0), keys: Object.keys(changes) })
  },
  bridge_action_decide: ({ action_id, decision }) => {
    const action = actions().find((a) => a.id === action_id)
    const status = decision === "confirm" ? "executed" : "dismissed"
    if (action) {
      state.actions.set(action.id, { status, decided_ts: ago(0), decided_by: HUMAN })
      // Carry out what was confirmed, so that orders and proposals agree with the Assistant.
      if (decision === "confirm" && action.command === "approve_order") approveOrder(Number(action.payload.order_id))
      if (decision === "confirm" && action.command === "decide_proposal") {
        decideProposal(Number(action.payload.proposal_id), "accept", "Confirmed in the Assistant")
      }
    }
    return { ok: true, data: { action_id, status }, reasons: [] }
  },
  bridge_say: ({ text, conversation_id }) => {
    const conversation = conversation_id ?? 1
    for (const [author, said] of [[HUMAN, text], ["bridge", REPLY]]) {
      state.messages.push({ id: ++messageId, conversation_id: conversation, author, kind: "text", text: said, ts: ago(0), context: null, refs: [], action: null })
    }
    return done({ conversation_id: conversation, message_id: messageId })
  },
  say: () => done({ message_id: ++messageId, chat_id: 1 }),
} satisfies DemoCommands
