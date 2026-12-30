/** Map of one analysis: which agents spoke to each other, what each of them used, and how it ended. */
import type { ReadContext } from "../types.ts";

// These tools send a message or a proposal: the map draws them as arrows, not as data an agent used.
const ARROW_TOOLS = ["send_message", "submit_proposal", "decide_proposal"];

/** Links between agents, tools used, proposal and order of a cycle; null when it does not exist. */
export function analysisMap(context: ReadContext, args: { id: number }) {
  const { db } = context;
  const cycle = db.get("SELECT id, ticker, status, opened_ts, closed_ts, outcome FROM cycles WHERE id = ?", args.id);
  if (!cycle) return null;
  // A message is stored in the chat of the agent that reads it. An agent also keeps its own replies in
  // its own chat, and the system writes there too: neither is one agent speaking to another.
  const links = db.all(
    `SELECT m.author AS "from", c.agent AS "to", COUNT(*) AS messages
     FROM messages m JOIN chats c ON c.id = m.chat_id
     WHERE m.cycle_id = ? AND m.kind = 'original' AND m.author != c.agent AND m.author != 'system'
     GROUP BY m.author, c.agent ORDER BY MIN(m.id)`,
    args.id,
  );
  const tools = db.all(
    `SELECT agent, tool, COUNT(*) AS calls, SUM(error IS NOT NULL) AS errors
     FROM tool_calls WHERE cycle_id = ? AND tool NOT IN (${ARROW_TOOLS.map(() => "?").join(", ")})
     GROUP BY agent, tool ORDER BY MIN(id)`,
    args.id, ...ARROW_TOOLS,
  );
  const proposal = db.get(
    `SELECT id, agent, status, direction, conviction, reason, decided_by, decision_reason
     FROM proposals WHERE cycle_id = ? ORDER BY id DESC LIMIT 1`,
    args.id,
  );
  const order = db.get(
    `SELECT o.id, o.side, o.status, o.approval_status FROM orders o
     JOIN proposals p ON p.id = o.proposal_id WHERE p.cycle_id = ? ORDER BY o.id DESC LIMIT 1`,
    args.id,
  );
  // Why the system ended the analysis without a trade.
  const stopped = db.get(
    `SELECT text FROM messages WHERE cycle_id = ? AND author = 'system' AND text LIKE 'Auto-deferred:%'
     ORDER BY id DESC LIMIT 1`,
    args.id,
  );
  return {
    ...cycle,
    links,
    tools,
    proposal: proposal ?? null,
    order: order ?? null,
    stopped_because: stopped?.text ?? null,
  };
}
