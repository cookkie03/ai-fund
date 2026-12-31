/** The briefing summary: the office events condensed by the Bridge's model, written once and kept. */
import { HarnessError, type ModelReply } from "../agents/types.ts";
import { logger } from "../log.ts";
import { briefing } from "../runtime/reads/briefing.ts";
import { getFlag, setFlag } from "../storage/office/tickers.ts";
import { buildAgentSpec } from "../workflows/agent-specs.ts";
import { budget, hideKeys, logReply, nowIso, type BridgeContext } from "./context.ts";

const log = logger("bridge.briefing");

const SUMMARY_REQUEST =
  "Write the operator's briefing in at most three plain sentences from the facts below. " +
  "Lead with what needs the operator's action. Do not add facts.\n\nFacts:\n";

const dollars = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** The briefing as plain facts: counts per item type and the value of the account. */
export function briefingFacts(
  items: { type: string }[], portfolio: { value: number; change_fraction: number } | null,
): string {
  if (!items.length) return "No relevant event or operation since the last check.";
  /** Counts the briefing items of one type. */
  const count = (type: string) => items.filter((item) => item.type === type).length;
  const facts: string[] = [];
  if (portfolio) {
    const percent = portfolio.change_fraction * 100;
    const sign = percent < 0 ? "" : "+";
    facts.push(`Portfolio at $${dollars.format(portfolio.value)} (${sign}${percent.toFixed(2)}%).`);
  }
  const lines: [string, (n: number) => string][] = [
    ["trade", (n) => `${n} trades executed or closed.`],
    ["order_pending", (n) => `${n} orders pending approval.`],
    ["proposal_pending", (n) => `${n} trading proposals pending the PM.`],
    ["alert", (n) => `${n} alerts recorded.`],
    ["halt", () => "Warning: Trading Halt activation recorded."],
    ["agent_error", (n) => `${n} agent errors or failures.`],
  ];
  for (const [type, line] of lines) {
    if (count(type)) facts.push(line(count(type)));
  }
  return facts.join(" ") || `${items.length} updates recorded in the office.`;
}

/**
 * Writes the summary of the briefing since `since` when there is none yet, and publishes `briefing.updated`.
 * Nothing is written once the daily budget is spent. With no items, or when the model fails, the summary is the
 * plain facts.
 */
export async function writeBriefingSummary(context: BridgeContext, since: string, signal: AbortSignal): Promise<void> {
  const { db } = context;
  const key = `summary:${since}`;
  const { limit, spent } = budget(context);
  if (getFlag(db, key) !== null || spent >= limit) return;

  const { items, portfolio } = briefing(context, { since });
  const facts = briefingFacts(items, portfolio);
  let summary = facts;
  let call: { model: string; reply: ModelReply } | null = null;
  if (items.length) {
    const spec = buildAgentSpec("bridge", context.settings(), context.env, db);
    let reply: ModelReply | null = null;
    try {
      await context.harness.run(spec, [{ role: "user", content: SUMMARY_REQUEST + facts }], [], {
        runTool: () => "",
        maxReplies: 1,
        onReply: (answer) => (reply = answer),
        signal,
      });
    } catch (error) {
      if (!(error instanceof HarnessError)) throw error;
      if (signal.aborted) return;
      log.warning(`Briefing summary failed, showing the plain facts: ${hideKeys(context.env, error.message)}`);
    }
    if (reply) {
      const answer = reply as ModelReply;
      summary = hideKeys(context.env, answer.content).trim() || facts;
      call = { model: spec.model, reply: answer };
    }
  }

  db.transaction(() => {
    setFlag(db, { key, value: summary, ts: nowIso(context) });
    if (call) logReply(context, call.model, "briefing_summary", call.reply);
    context.events.append({ type: "briefing.updated", subject: `briefing:${since}`, payload: { since }, actor: "bridge" });
  });
}
