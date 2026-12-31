/** A harness whose replies are written in advance, for tests and the demo cockpit: offline, at no cost. */

import { randomUUID } from "node:crypto";
import { errorText } from "../log.ts";
import { HarnessError, RunCancelled } from "./types.ts";
import type { AgentHarness, AgentSpec, ChatMessage, ToolCall, ToolSpec, Usage } from "./types.ts";

/** One scripted reply of the model; `done` (true unless given) ends the run after its tools. */
export type ScriptStep = { tool_calls?: ToolCall[]; content?: string; done?: boolean; usage?: Usage };

/** What the model was given; `turn` counts the replies already asked to this agent, from 0. */
export type ScriptedCall = { agent: AgentSpec; messages: ChatMessage[]; tools: ToolSpec[]; turn: number };

type Answer = ScriptStep | Error;
export type Script = Answer[] | ((call: ScriptedCall) => Answer | Promise<Answer>);

/** A harness that records what it is asked, in `calls`. */
export type ScriptedHarness = AgentHarness & { calls: ScriptedCall[]; callsFor(agentName: string): ScriptedCall[] };

/**
 * Play `script`: a function, or a list read by each agent from its start ("OK" once the list is over).
 * A step that is or throws an `Error` fails the run with a `HarnessError`.
 */
export function scriptedHarness(script: Script): ScriptedHarness {
  const calls: ScriptedCall[] = [];
  const turns = new Map<string, number>();
  /** The recorded calls made to this agent. */
  const callsFor = (agentName: string) => calls.filter((call) => call.agent.name === agentName);

  /** Records one model call and returns what the script answers; throws when the script gives an Error. */
  async function step(agent: AgentSpec, messages: ChatMessage[], tools: ToolSpec[]): Promise<ScriptStep> {
    const turn = turns.get(agent.name) ?? 0;
    turns.set(agent.name, turn + 1);
    const call = { agent, messages, tools, turn };
    calls.push(call);
    const result = typeof script === "function" ? await script(call) : (script[turn] ?? { content: "OK" });
    if (result instanceof Error) throw result;
    return result;
  }

  return {
    calls,
    callsFor,
    close: () => {},
    /** Plays the scripted replies for the agent, running the tools they ask for, like a real run without a model. */
    async run(agent, messages, tools, options) {
      const added: ChatMessage[] = [];
      let content = "";
      let toolCalls: ToolCall[] = [];
      for (let number = 1; number <= options.maxReplies; number++) {
        if (options.signal?.aborted) throw new RunCancelled("Run cancelled", added);
        let reply: ScriptStep;
        try {
          reply = await step(agent, [...messages, ...added], tools);
        } catch (error) {
          throw new HarnessError(errorText(error), added);
        }
        content = reply.content ?? "";
        toolCalls = reply.tool_calls ?? [];
        const usage = reply.usage ?? { prompt_tokens: 0, completion_tokens: 0, cost: null };
        options.onReply?.({ content, tool_calls: toolCalls, usage, duration_ms: 0 });
        added.push({ role: "assistant", content, tool_calls: toolCalls.length ? toolCalls : null });
        for (const call of toolCalls) {
          const result = await options.runTool(call);
          added.push({ role: "tool", name: call.name, tool_call_id: call.id, content: result });
        }
        if ((reply.done ?? true) || toolCalls.length === 0 || number === options.maxReplies) break;
        if (options.keepGoing && !options.keepGoing()) break;
      }
      return { run_id: randomUUID().replaceAll("-", ""), content, finished: toolCalls.length === 0, messages: added };
    },
  };
}

const TICKERS = ["AAPL", "GOOGL", "META", "MSFT", "AMD", "JPM", "XOM", "LLY", "TSLA", "NVDA"];

/** A token and cost usage record. */
function usage(prompt_tokens: number, completion_tokens: number, cost: number): Usage {
  return { prompt_tokens, completion_tokens, cost };
}

/** The scripted Bridge of the demo cockpit: it picks a tool from words of the user, then comments on it. */
export function scriptedBridge(): ScriptedHarness {
  return scriptedHarness(({ agent, messages }) => {
    if (agent.name !== "bridge") return { content: "OK" };
    const last = messages.at(-1)?.content ?? "";
    // The commentary turn that follows the execution or rejection of a proposed action.
    if (last.includes("executed successfully") || last.includes("rejected by")) {
      const content = "I verified the market update. The operation was recorded regularly.";
      return { content, usage: usage(250, 40, 0.01) };
    }
    const userIndex = messages.findLastIndex((message) => message.role === "user");
    const asked = (messages[userIndex]?.content ?? "").toLowerCase();
    const closing = asked.includes("close") || asked.includes("sell");
    const relaying = ["ask ", "message to", "relay"].some((words) => asked.includes(words));
    const watching = asked.includes("watchlist");
    const ticker = TICKERS.find((symbol) => asked.includes(symbol.toLowerCase())) ?? "NVDA";

    if (!messages.slice(userIndex + 1).some((message) => message.role === "tool")) {
      let call: ToolCall = { id: "tc-read-1", name: "read_portfolio", args: {} };
      if (closing) {
        const summary = `Close 5 ${ticker} shares at market`;
        const args = { command: "close_position", payload: { ticker, qty: 5 }, summary };
        call = { id: "tc-close-1", name: "propose_action", args };
      } else if (relaying) {
        const args = { agent: "technical_analyst", topic: "AMD", text: "Can you check the technical levels?" };
        call = { id: "tc-msg-1", name: "message_agent", args };
      } else if (watching) {
        call = { id: "tc-watch-1", name: "add_watchlist", args: { ticker: "TSLA", note: "Flagged by Luca" } };
      }
      return { tool_calls: [call], done: false, usage: usage(200, 50, 0.01) };
    }

    let content = "I checked the portfolio situation and ongoing operations. Everything is aligned.";
    if (closing) {
      content =
        `I reviewed the ${ticker} position and prepared the proposal to close 5 shares at market. ` +
        "The action is recorded pending your explicit confirmation in the UI.";
    } else if (relaying) {
      content =
        "I forwarded the request to Technical Analyst on your behalf on the AMD chat. " +
        "As soon as it responds, the summary will appear here.";
    } else if (watching) {
      content = "I added TSLA to the office watchlist as requested.";
    }
    return { content, usage: usage(300, 80, 0.015) };
  });
}
