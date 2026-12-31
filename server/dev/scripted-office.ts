/** Scripted agents playing one complete analysis: the desk asks the analysts, proposes, and the PM accepts. */
import { scriptedBridge, scriptedHarness, type ScriptedCall, type ScriptStep } from "../src/agents/scripted-harness.ts";
import type { AgentHarness, ToolCall } from "../src/agents/types.ts";
import type { OfficeDb } from "../src/storage/office-db.ts";

type Calls = [tool: string, args: Record<string, unknown>][];

/** What each analyst reads and writes before it replies (the ticker is added to every call). */
const ANALYSTS: Record<string, Calls> = {
  technical_analyst: [["ohlcv", { limit: 50 }], ["indicators", {}], ["set_coefficients", { k_stop: 1.5, k_tp: 4 }]],
  fundamental_analyst: [["financials", {}], ["ratios", {}]],
  sentiment_analyst: [["news_by_ticker", { limit: 5 }]],
  risk_analyst: [["portfolio_risk", {}], ["set_coefficients", { k_entry: 0.2, risk_fraction: 0.002 }]],
};

/** One reply of the model with its tool calls and what it cost. */
function reply(calls: Calls, content = "", done = true): ScriptStep {
  const tool_calls: ToolCall[] = calls.map(([name, args], index) => ({ id: `call-${index}`, name, args }));
  return { tool_calls, content, done, usage: { prompt_tokens: 900, completion_tokens: 120, cost: 0.004 } };
}

/** The ticker agent: first it asks the four analysts, once they answered it proposes. */
function deskReply(db: OfficeDb, cycleId: number, ticker: string): ScriptStep {
  // A ticker already held or with an order waiting is left alone, so that the seeded states stay as they are.
  const busy = db.get(
    "SELECT ticker FROM trades WHERE ticker = ? AND closed_ts IS NULL " +
      "UNION SELECT ticker FROM orders WHERE ticker = ? AND status IN ('pending', 'submitted')",
    ticker, ticker,
  );
  if (busy) return reply([], `${ticker}: already held or waiting, nothing to add.`);
  const { replies } = db.get<{ replies: number }>(
    "SELECT COUNT(DISTINCT author) AS replies FROM messages WHERE cycle_id = ? AND author LIKE '%_analyst'", cycleId,
  )!;
  if (replies < Object.keys(ANALYSTS).length) {
    const asked: Calls = Object.keys(ANALYSTS).map((agent) =>
      ["send_message", { to_agent: agent, ticker_or_theme: ticker, text: `Your view on ${ticker}?` }]);
    const calls: Calls = [["read_dossier", { ticker }], ...asked];
    return reply(calls);
  }
  const view = { ticker, direction: "buy", conviction: 0.7 };
  return reply([
    ["write_thesis", { ...view, pro: ["Trend intact"], contro: ["Rich valuation"] }],
    ["submit_proposal", { ...view, reason: "The four analysts agree on a small entry." }],
  ]);
}

/** The Portfolio Manager accepts the proposal of its cycle, if one is waiting. */
function managerReply(db: OfficeDb, cycleId: number, ticker: string): ScriptStep {
  const row = db.get("SELECT id FROM proposals WHERE cycle_id = ? AND status = 'pending'", cycleId);
  if (!row) return reply([]);
  const decision = { proposal_id: row.id, action: "accept", reason: "Within limits, sized small." };
  return reply([["read_draft", { ticker }], ["decide_proposal", decision]]);
}

/** What an agent answers, from who it is and the cycle named in its prompt. */
function officeReply(db: OfficeDb, { agent, messages, tools }: ScriptedCall): ScriptStep {
  if (agent.name === "bridge") return { content: "Nothing needs your attention: the office is working as usual." };
  if (tools.some((tool) => tool.name === "judge_decision")) {
    return reply([["judge_decision", { decision_quality: "good", reasoning: "The plan was followed." }]]);
  }
  if (tools.some((tool) => tool.name === "record_lesson")) {
    return reply([["record_lesson", { lesson: "Wait for volume before entering." }]]);
  }
  const header = /Cycle #(\d+) on ticker ([A-Z.]+)\./.exec(agent.systemPrompt);
  if (!header) return reply([], "Noted: nothing changed since the last check.");
  const cycleId = Number(header[1]);
  const ticker = header[2]!;

  if (agent.name.startsWith("ticker:")) return deskReply(db, cycleId, ticker);
  if (agent.name === "portfolio_manager") return managerReply(db, cycleId, ticker);
  if (messages.at(-1)?.role === "tool") return reply([], `${ticker}: my section is written, no blocking issue.`);
  const calls: Calls = (ANALYSTS[agent.name] ?? []).map(([tool, args]) => [tool, { ticker, ...args }]);
  calls.push(["write_analysis", { ticker, section_text: `Synthetic ${agent.name} view on ${ticker}.` }]);
  return reply(calls, "", false);
}

/** The harness of the synthetic office; it pauses before a reply so that the cockpit shows the agent at work. */
export function scriptedOffice(db: () => OfficeDb, stepSeconds: number): AgentHarness {
  const office = scriptedHarness(async (call) => {
    await new Promise((resolve) => setTimeout(resolve, stepSeconds * 1000));
    return officeReply(db(), call);
  });
  const bridge = scriptedBridge();
  return {
    close: () => {},
    /** A conversation goes to the scripted Bridge; a run without tools (a summary) and the agents to the office. */
    run(agent, messages, tools, options) {
      const chat = agent.name === "bridge" && tools.length > 0;
      return (chat ? bridge : office).run(agent, messages, tools, options);
    },
  };
}
