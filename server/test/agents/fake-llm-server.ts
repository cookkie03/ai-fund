/** A fake OpenAI-compatible server: answers /chat/completions with scripted replies, offline. */

import { createServer } from "node:http";
import type { IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";

type Reply = {
  content?: string;
  tool_calls?: { id: string; name: string; args: unknown }[];
  usage?: Record<string, number>;
};

/** A number is an HTTP error, "hang" never answers, an object is a reply of the model. */
export type Step = number | "hang" | Reply;

/** Starts a local fake model server that answers with the scripted steps and records the requests. */
export async function fakeLlmServer(script: Step[], efforts?: string[]) {
  const steps = [...script];
  // biome-ignore lint: the request bodies are read freely by the tests
  const requests: any[] = [];
  const headers: IncomingHttpHeaders[] = [];
  const state = { dropped: 0 }; // requests the client closed before the answer was complete

  const server = createServer(async (request, response) => {
    if (request.method === "GET") {
      const model = efforts ? { id: "fake", reasoning: { supported_efforts: efforts } } : { id: "fake" };
      response.end(JSON.stringify({ data: [model] }));
      return;
    }
    let body = "";
    for await (const chunk of request) body += chunk;
    headers.push(request.headers);
    requests.push(JSON.parse(body));
    response.on("close", () => {
      if (!response.writableFinished) state.dropped++;
    });
    const step = steps.shift() ?? 500;
    if (step === "hang") return;
    if (typeof step === "number") {
      response.writeHead(step).end();
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    const calls = (step.tool_calls ?? []).map((call, index) => ({
      index,
      id: call.id,
      type: "function",
      function: { name: call.name, arguments: JSON.stringify(call.args) },
    }));
    const delta = { role: "assistant", content: step.content ?? "", tool_calls: calls };
    for (const chunk of [
      { choices: [{ index: 0, delta }] },
      { choices: [{ index: 0, delta: {}, finish_reason: calls.length ? "tool_calls" : "stop" }] },
      { choices: [], usage: step.usage ?? { prompt_tokens: 10, completion_tokens: 5 } },
    ]) {
      response.write(`data: ${JSON.stringify({ id: "x", model: "fake", ...chunk })}\n\n`);
    }
    response.end("data: [DONE]\n\n");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    requests,
    headers,
    state,
    /** Closes the fake server and its connections. */
    async [Symbol.asyncDispose]() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
