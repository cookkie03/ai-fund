/** The invented Assistant: its conversations, the actions it prepared and the briefing. */
import type { ReadAnswer } from "../client.ts"
import { ago, DAY, HOUR, HUMAN, MIN, NotFound, round, type DemoReads, textOf } from "./base.ts"
import { proposals } from "./dossiers.ts"
import { orders } from "./orders.ts"
import { DAY_START_EQUITY, equity } from "./portfolio.ts"
import { state } from "./state.ts"

type Action = ReadAnswer<"bridge_actions">[number]
type Message = ReadAnswer<"bridge_conversation">["messages"][number]

/** An action that waits for your confirmation, with what was decided during this visit. */
function action(id: number, command: string, payload: Action["payload"], summary: string, detail: unknown): Action {
  return {
    id, command, payload, summary, capital: true, status: "pending", preview: { ok: true, reasons: [], detail },
    result_reasons: [], decided_ts: null, decided_by: null, conversation_id: 1, created_ts: ago(40 * MIN),
    ...state.actions.get(id),
  }
}

/** The actions the Assistant prepared. */
export const actions = (): Action[] => [
  action(1, "decide_proposal", { proposal_id: 505, action: "accept", confirm: true }, "Accept the AVGO proposal", { sizing_fraction: 0.08, risk_reward: 1.9 }),
  action(2, "approve_order", { order_id: 302, confirm: true }, "Approve order 302 (AVGO)", { notional: 2_574 }),
]

const CONVERSATIONS = [
  { id: 1, title: "Morning review", age: 2 * DAY },
  { id: 2, title: "Why is NVDA at the top", age: 5 * HOUR },
]

/** The messages of a conversation, oldest first. */
function messages(conversation: number): Message[] {
  /** One message of the demo history. */
  const said = (
    id: number, author: string, age: number, text: string, more: Partial<Message> = {},
  ): Message => ({ id, conversation_id: conversation, author, kind: "text", text, ts: ago(age), context: null, refs: [], action: null, ...more })
  const history = conversation === 1
    ? [
        said(1, HUMAN, 2 * DAY, "What requires my attention today?"),
        said(2, "bridge", 2 * DAY - 2 * MIN, "Two proposals awaiting, an order to approve and the NVDA cycle in progress. Nothing else urgent."),
        said(3, HUMAN, 45 * MIN, "Show me the AVGO proposal."),
        said(4, "bridge", 40 * MIN, "I have prepared the AVGO proposal approval: 8% of capital, R:R 1.9.", { kind: "action", refs: [{ type: "proposal", id: "505", label: "AVGO" }], action: actions()[0] }),
      ]
    : conversation === 2
      ? [
          said(11, HUMAN, 5 * HOUR, "Why is NVDA at the top of the list this morning?", { refs: [{ type: "ticker", id: "NVDA", label: "NVDA" }] }),
          said(12, "bridge", 4 * HOUR, "Double the volume vs the 20-session average and the 132 support holding. Technical confirms the setup; Risk flags the sector at 41%.", { kind: "agent_relay", refs: [{ type: "agent", id: "technical_analyst", label: "Technical Analyst" }] }),
        ]
      : []
  return [...history, ...state.messages.filter((m) => m.conversation_id === conversation)]
}

/** The conversations with their last message and the actions still waiting. */
function conversations(): ReadAnswer<"bridge_conversations"> {
  return CONVERSATIONS.map(({ id, title, age }) => {
    const all = messages(id)
    const last = all[all.length - 1]
    return {
      id, title, created_ts: ago(age), updated_ts: last.ts, status: "idle", archived: false,
      message_count: all.length, last_message: { author: last.author, text: last.text, ts: last.ts },
      pending_actions: actions().filter((a) => a.conversation_id === id && a.status === "pending").length,
    }
  })
}

/** What changed since yesterday, without the items already seen. */
function briefing(): ReadAnswer<"briefing"> {
  const all: ReadAnswer<"briefing">["items"] = [
    { id: "b1", type: "order_pending", ts: ago(42 * MIN), title: "Order 302 waits for approval", detail: "AVGO, 12 shares at 214.50", ticker: "AVGO", ref: { type: "order", id: "302" }, severity: "attention" },
    { id: "b2", type: "proposal_pending", ts: ago(45 * MIN), title: "AVGO proposal pending", detail: "8% of equity, R:R 1.9", ticker: "AVGO", ref: { type: "proposal", id: "505" }, severity: "attention" },
    { id: "b3", type: "alert", ts: ago(2 * HOUR), title: "Technology is above the sector limit", detail: "Technology at 41% against a 30% limit", ticker: null, ref: null, severity: "critical" },
    { id: "b4", type: "trade", ts: ago(6 * HOUR), title: "Trade closed: MSFT", detail: "+277.2 on 14 shares", ticker: "MSFT", ref: { type: "trade", id: "210" }, severity: "info" },
  ]
  const items = all.filter((item) => !state.briefingSeen || item.ts > state.briefingSeen)
  return {
    since: ago(DAY), generated_ts: ago(30 * MIN), summary_ts: ago(30 * MIN),
    summary_text: "Portfolio stable, two decisions pending and a warning on the technology sector weight.",
    portfolio: { value: equity(), change: round(equity() - DAY_START_EQUITY), change_fraction: round(equity() / DAY_START_EQUITY - 1, 4) },
    counts: {
      trades: items.filter((i) => i.type === "trade").length,
      orders_pending: orders().filter((o) => o.approval_status === "pending").length,
      proposals_pending: proposals().filter((p) => p.status === "pending").length,
      proposals_decided: proposals().filter((p) => p.status !== "pending").length,
      alerts: items.filter((i) => i.type === "alert").length,
      agent_errors: 0,
    },
    items,
  }
}

export const assistantReads = {
  briefing,
  bridge_conversations: (q) => conversations()
    .filter((c) => c.title.toLowerCase().includes(textOf(q.q).toLowerCase()))
    .slice(0, Number(q.limit ?? 50)),
  bridge_conversation: (q) => {
    const id = Number(q.id ?? q.conversation_id)
    const found = conversations().find((c) => c.id === id)
    if (!found) throw new NotFound("Bridge conversation not found")
    const { message_count: _count, last_message: _last, pending_actions: _pending, ...conversation } = found
    return { ...conversation, messages: messages(id) }
  },
  bridge_actions: (q) => actions().filter((a) => !q.status || a.status === q.status),
} satisfies DemoReads
