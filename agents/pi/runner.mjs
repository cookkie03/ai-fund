// Runs one agent with Pi and exits. Python (agents/pi_backend.py) starts this process.
//
// The two sides exchange one JSON object per line:
//   Python -> Pi   first line: the request (model, prompt, messages, tools)
//   Pi -> Python   reply, tool_call*, tool_result, turn_end*, done, error   (* waits for an answer)
//   Python -> Pi   the answer to the last question
// Pi gets only the tools listed in the request, and every tool runs in Python.
import { createInterface } from "node:readline";
import { Agent } from "@earendil-works/pi-agent-core";
import { streamSimple } from "@earendil-works/pi-ai/api/openai-completions";

console.log = console.error; // stdout belongs to the protocol

const input = createInterface({ input: process.stdin });
let giveAnswer;
const nextLine = () => new Promise((resolve) => { giveAnswer = resolve; });
const send = (message) => process.stdout.write(JSON.stringify(message) + "\n");
const ask = (question) => { const answer = nextLine(); send(question); return answer; };
input.on("line", (line) => giveAnswer(JSON.parse(line)));
input.on("close", () => process.exit(0)); // Python is gone: do not stay alive alone

const request = await nextLine();
let httpStatus = null;
let reportedCost = null;

// Keep the last HTTP status and the cost the provider reports: Pi alone reads the cost of OpenRouter only.
const callModel = (model, context, options) => {
  httpStatus = null;
  reportedCost = null;
  return streamSimple(model, context, {
    ...options,
    ...request.limits,
    // Pi always sends a limit on the answer; AI Fund does not know the model's one and leaves it to the provider.
    onPayload: ({ max_tokens, max_completion_tokens, ...payload }) => payload,
    onResponse: (response) => { httpStatus = response.status; },
    onProviderStreamEvent: (chunk) => { reportedCost = chunk?.usage?.cost ?? reportedCost; },
  });
};

const tools = request.tools.map((tool) => ({
  ...tool,
  label: tool.name,
  execute: async (id, args) => {
    const answer = await ask({ type: "tool_call", id, name: tool.name, args });
    return { content: [{ type: "text", text: answer.content }], details: {} };
  },
}));

const textOf = (message) => message.content.filter((part) => part.type === "text").map((part) => part.text).join("");

const agent = new Agent({
  initialState: {
    systemPrompt: request.system_prompt,
    model: request.model,
    thinkingLevel: request.model.reasoning ? "medium" : "off", // thinkingLevelMap turns it into the chosen effort
    tools,
    messages: request.messages,
  },
  streamFn: callModel,
  getApiKey: () => request.api_key,
  identity: null, // do not name the application to the provider
  toolExecution: "sequential",
  finishTurn: async ({ message, toolResults }) => {
    if (message.stopReason === "error" || message.stopReason === "aborted" || toolResults.length === 0) return;
    const answer = await ask({ type: "turn_end" });
    return answer.continue ? undefined : { action: "end" };
  },
});

agent.subscribe((event) => {
  if (event.type !== "message_end") return;
  const message = event.message;
  if (message.role === "toolResult") {
    send({ type: "tool_result", id: message.toolCallId, content: textOf(message) });
  } else if (message.role === "assistant" && message.stopReason !== "error" && message.stopReason !== "aborted") {
    const { input: fresh, cacheRead, cacheWrite, output } = message.usage;
    send({
      type: "reply",
      content: textOf(message),
      tool_calls: message.content
        .filter((part) => part.type === "toolCall")
        .map((call) => ({ id: call.id, name: call.name, args: call.arguments })),
      usage: { prompt_tokens: fresh + cacheRead + cacheWrite, completion_tokens: output, cost: reportedCost },
    });
  }
});

try {
  await agent.continue();
  const error = agent.state.errorMessage;
  send(error ? { type: "error", status: httpStatus, message: error } : { type: "done" });
} catch (error) {
  send({ type: "error", status: null, message: String(error) });
}
process.stdout.write("", () => process.exit(0));
