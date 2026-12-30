/** Conversations with the Bridge, the actions it proposed, the briefing and the saved versions. */
import { updateSettings } from "../../src/config/settings-store.ts";
import { createDbBackup } from "../../src/storage/backup.ts";
import {
  appendBridgeMessage, createBridgeAction, createBridgeConversation, setBriefingSeen, updateBridgeAction,
  type BridgeActionStatus, type BridgeMessageKind,
} from "../../src/storage/office/bridge.ts";
import { setFlag } from "../../src/storage/office/tickers.ts";
import { insertBackupRecord, insertPromptVersion } from "../../src/storage/office/versions.ts";
import type { Seed } from "./index.ts";

type Action = [command: string, payload: object, summary: string, status: BridgeActionStatus];
type Line = [author: string, text: string, kind?: BridgeMessageKind, action?: Action];

// title, ticker, minutes ago, archived, the messages
const CONVERSATIONS: [string, string, number, boolean, Line[]][] = [
  ["AMD levels and support", "AMD", 40, false, [
    ["luca", "Ask the Technical Analyst to check the support levels of AMD."],
    ["bridge", "I forwarded your request to the Technical Analyst."],
    ["technical_analyst", "AMD support confirmed, with a bullish divergence on the hourly bars.", "agent_relay"],
    ["bridge", "The Technical Analyst confirms the AMD support."],
  ]],
  ["Reducing semiconductor exposure", "NVDA", 25, false, [
    ["luca", "Close 10 NVDA shares at market to protect profits."],
    ["bridge", "I prepared the sale: it touches capital and waits for your confirmation.", "action",
      ["close_position", { ticker: "NVDA", qty: 10 }, "Close 10 NVDA shares at market", "pending"]],
  ]],
  ["Tech position management", "MSFT", 180, false, [
    ["luca", "Raise the MSFT stop."],
    ["bridge", "Action confirmed and executed successfully.", "action",
      ["modify_exit", { ticker: "MSFT", stop_price: 415 }, "Raise the MSFT stop to 415", "executed"]],
    ["bridge", "Action rejected.", "action",
      ["decide_proposal", { proposal_id: 1, action: "reject" }, "Reject the MSFT proposal", "dismissed"]],
    ["bridge", "The sale could not be sent.", "action",
      ["close_position", { ticker: "MSFT" }, "Close MSFT", "failed"]],
  ]],
  ["AAPL quarterly analysis", "AAPL", 2880, true, [
    ["luca", "How did the AAPL margins go?"],
    ["bridge", "Gross margins grew, thanks to services."],
  ]],
];

/** Writes what the Assistant and Settings pages show. */
export function seedBridge({ db, at }: Seed): void {
  for (const [title, ticker, minutes, archived, lines] of CONVERSATIONS) {
    const conversationId = createBridgeConversation(db, { title, createdTs: at(minutes), archived });
    lines.forEach(([author, text, kind = "text", action], index) => {
      const ts = at(minutes - 1 - index);
      let actionId: number | null = null;
      if (action) {
        const [command, payload, summary, status] = action;
        const preview = { ok: true, reasons: [], detail: payload };
        actionId = createBridgeAction(db, { conversationId, command, payload, summary, preview, createdTs: ts });
        if (status !== "pending") {
          updateBridgeAction(db, { actionId, status, decidedTs: ts, decidedBy: "luca" });
        }
      }
      const refs = [{ type: "ticker", id: ticker, label: ticker }];
      appendBridgeMessage(db, { conversationId, author, kind, text, ts, actionId, refs, context: { ticker } });
    });
  }

  // The briefing covers the last 18 hours and already has its summary.
  const since = at(18 * 60);
  setBriefingSeen(db, since);
  const summary = "Orders are waiting for your approval, a proposal is open and trading was halted for a while.";
  setFlag(db, { key: `summary:${since}`, value: summary, ts: at(5) });
  for (const [minutes, status] of [[240, "halted"], [230, "resumed"]] as const) {
    db.run(
      "INSERT INTO events (ts, type, actor, subject, payload) VALUES (?, 'halt.changed', 'luca', 'halt', ?)",
      at(minutes), JSON.stringify({ status, reason: "Volatility before the opening" }),
    );
  }

  updateSettings(db, { max_parallel: 4 }, { actor: "luca", reason: "More cycles at once", confirm: true });
  insertPromptVersion(db, {
    agent: "market_analyst", actor: "luca", reason: "Shorter answers", text: "You are the Market Analyst. Be brief.",
  });
  insertBackupRecord(db, { name: "backup_seed.db", sizeBytes: 1_048_576, ts: at(1440) });
}

/** A backup file made now; it must be taken outside the transaction of the scenario. */
export function seedBackup(db: Seed["db"]): void {
  const { name, size_bytes } = createDbBackup(db);
  insertBackupRecord(db, { name, sizeBytes: size_bytes });
}
