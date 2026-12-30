/** A local HTTP server that answers like Alpaca and records what it was asked. */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { TestContext } from "node:test";
import { alpacaBroker } from "../../src/brokers/alpaca.ts";

export type Request = { method: string; path: string; query: Record<string, string>; body: any; key: string };
/** Status and JSON body; a string body is sent as it is; undefined never answers. */
export type Answer = [number, unknown?] | undefined;

/** Starts a local fake Alpaca server and a broker client that talks to it. */
export async function fakeAlpaca(t: TestContext, answer: (request: Request) => Answer, timeoutMs = 2_000) {
  const requests: Request[] = [];
  const server = createServer((incoming, outgoing) => {
    let text = "";
    incoming.on("data", (chunk) => (text += chunk));
    incoming.on("end", () => {
      const url = new URL(incoming.url ?? "/", "http://localhost");
      const request = {
        method: incoming.method ?? "",
        path: url.pathname,
        query: Object.fromEntries(url.searchParams),
        body: text ? JSON.parse(text) : null,
        key: `${incoming.headers["apca-api-key-id"]}/${incoming.headers["apca-api-secret-key"]}`,
      };
      requests.push(request);
      const reply = answer(request);
      if (!reply) return;
      const [status, body] = reply;
      outgoing.writeHead(status, status === 302 ? { location: "http://elsewhere.invalid/" } : {});
      outgoing.end(typeof body === "string" || body === undefined ? body : JSON.stringify(body));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const credentials = { apiKey: "test-key", secretKey: "test-secret", tradingUrl: `${url}/v2/` };
  return { url, requests, broker: alpacaBroker(credentials, { timeoutMs, retryDelayMs: 1, cancelPollMs: 1 }) };
}

/** An order as Alpaca writes it. */
export function alpacaOrder(changes: Record<string, unknown> = {}) {
  return {
    id: "o-1", client_order_id: "c-1", symbol: "AAPL", asset_class: "us_equity", side: "sell",
    type: "limit", order_type: "limit", order_class: "simple", status: "new", qty: "10", notional: null,
    filled_qty: "0", limit_price: null, stop_price: null, filled_avg_price: null,
    submitted_at: "2026-10-30T14:00:00Z", filled_at: null, updated_at: "2026-10-30T14:01:00Z",
    replaced_by: null, legs: null, ...changes,
  };
}
