/** Test harness: an office on an in-memory database, the fake broker, fake market data and scripted agents. */
import { scriptedHarness, type ScriptedCall, type ScriptStep } from "../../src/agents/scripted-harness.ts";
import type { ToolCall } from "../../src/agents/types.ts";
import { officeSettingsSchema, type OfficeSettings } from "../../src/config/office-settings.ts";
import { createOrderFlow } from "../../src/execution/order-flow.ts";
import type { ApprovalMode } from "../../src/execution/order-types.ts";
import { createTradeManager } from "../../src/execution/trade-manager.ts";
import { createEventLog } from "../../src/runtime/events.ts";
import type { ScheduledTask } from "../../src/scheduling/tasks.ts";
import { getOrCreateChat, listMessages } from "../../src/storage/office/agents.ts";
import { openOfficeDb, type OfficeDb } from "../../src/storage/office-db.ts";
import type { MarketData } from "../../src/tools/market-data.ts";
import { createOffice } from "../../src/workflows/context.ts";
import { FakeBroker } from "../brokers/fake-broker.ts";
import { fakeMarketData, NOW } from "../tools/fakes.ts";

export { NOW };

type Answer = ScriptStep | Error;
/** Replies per agent name, in order (then plain "OK"), or one function answering every call. */
export type Script = Record<string, Answer[]> | ((call: ScriptedCall) => Answer);

/** A scripted model reply that calls these tools. */
export function calls(...pairs: [name: string, args: Record<string, unknown>][]): ScriptStep {
  return { tool_calls: pairs.map(([name, args], i): ToolCall => ({ id: `${name}-${i}`, name, args })) };
}

/** A scripted `send_message` call. */
export function write(to: string, ticker = "AAPL", text = "Levels?"): [string, Record<string, unknown>] {
  return ["send_message", { to_agent: to, ticker_or_theme: ticker, text }];
}

/** A scripted reply that submits a proposal. */
export function propose(direction: string, ticker = "AAPL", reason = "Opportunity"): ScriptStep {
  return calls(["submit_proposal", { ticker, direction, conviction: 0.8, reason }]);
}

/** The check the PM must schedule before accept_order or defer. */
export const NEXT_CHECK: [string, Record<string, unknown>] =
  ["schedule_next_check", { ticker: "AAPL", when: "2026-06-10T10:00:00Z" }];

export const DEFER = calls(["decide_proposal", {
  proposal_id: 1, action: "defer", reason: "Wait", when: "2026-06-10T10:00:00Z",
}]);
export const ACCEPT = calls(["decide_proposal", { proposal_id: 1, action: "accept", reason: "Approve" }]);

/** The ticker agent asks Technical and Risk, then proposes. */
export function desk(direction = "buy"): Record<string, Answer[]> {
  return {
    "ticker:AAPL": [calls(write("technical_analyst"), write("risk_analyst", "AAPL", "Bear case?")), propose(direction)],
    technical_analyst: [{ content: "Uptrend above SMA50" }],
    risk_analyst: [{ content: "Risk acceptable" }],
  };
}

/** Builds a test office with a scripted model, a fake broker and a memory database. */
export function createTestOffice(options: {
  script?: Script; settings?: OfficeSettings; approvalMode?: ApprovalMode; marketData?: MarketData;
  db?: OfficeDb; now?: Date;
} = {}) {
  const db = options.db ?? openOfficeDb(":memory:");
  const events = createEventLog(db);
  db.eventLog = events;
  const broker = new FakeBroker();
  const time = { now: options.now ?? NOW };
  /** The test clock. */
  const clock = () => time.now;
  const flow = createOrderFlow({
    db, broker, trades: createTradeManager(db, broker, clock), clock, approvalMode: options.approvalMode,
  });
  const script = options.script ?? {};
  const harness = scriptedHarness(
    typeof script === "function" ? script : ({ agent, turn }) => script[agent.name]?.[turn] ?? { content: "OK" },
  );
  const settings = options.settings ?? officeSettingsSchema.parse({});
  const office = createOffice({
    flow, harness, settings, marketData: options.marketData ?? fakeMarketData(), sleep: async () => {},
  });
  return {
    office, db, broker, harness, events, time,
    inbox: (kind?: string) =>
      db.all<{ kind: string; text: string }>("SELECT kind, text FROM inbox ORDER BY id")
        .filter((item) => !kind || item.kind === kind).map((item) => item.text),
    chat: (agent: string, topic = "AAPL") =>
      listMessages(db, getOrCreateChat(db, agent, topic)).map((message) => message.text),
    column: (sql: string) => db.all<Record<string, unknown>>(sql).map((row) => Object.values(row)[0]),
  };
}

/** A test scheduled task. */
export function taskFor(fields: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    agent: "portfolio_manager", chat: "AAPL", when: NOW, source: "agent", reason: "Analyze", data: {},
    mergedFrom: [], taskId: "", attempts: 0, nextAttemptNotBefore: null, ...fields,
  };
}
