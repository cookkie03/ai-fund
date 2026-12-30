import assert from "node:assert/strict";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { alpacaTradeUpdateStream, streamUrl } from "../../src/brokers/alpaca-stream.ts";
import type { StreamOptions, StreamSocket } from "../../src/brokers/alpaca-stream.ts";
import { alpacaOrder } from "./fake-alpaca.ts";

/** A socket driven by the test. */
class FakeSocket implements StreamSocket {
  binaryType = "blob";
  sent: any[] = [];
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  /** Records the message sent to the fake socket. */
  send(text: string) {
    this.sent.push(JSON.parse(text));
  }
  /** Marks the fake socket as closed. */
  close() {
    this.closed = true;
  }
  /** A message from Alpaca, as the binary frame the trading stream sends. */
  receive(message: object) {
    this.onmessage?.({ data: new TextEncoder().encode(JSON.stringify(message)).buffer });
  }
  /** Simulates the broker accepting the keys. */
  authorize() {
    this.onopen?.();
    this.receive({ stream: "authorization", data: { status: "authorized", action: "authenticate" } });
  }
}

/** Starts a trade update stream on fake sockets. */
function start(t: TestContext, options: Partial<StreamOptions> = {}) {
  const sockets: FakeSocket[] = [];
  const urls: string[] = [];
  const stream = alpacaTradeUpdateStream({
    apiKey: "key", secretKey: "secret", tradingUrl: "https://paper-api.alpaca.markets/v2",
    backoffInitialMs: 5, backoffMaxMs: 20, keepaliveMs: 10_000,
    openSocket: (url) => {
      urls.push(url);
      sockets.push(new FakeSocket());
      return sockets.at(-1)!;
    },
    ...options,
  });
  t.after(() => stream.stop());
  stream.start();
  stream.start(); // a second start does nothing
  return { stream, sockets, urls };
}

test("authenticates, listens, then reconciles", async (t) => {
  let reconciled = 0;
  const { stream, sockets, urls } = start(t, { onReconnect: () => reconciled++ });
  const socket = sockets[0]!;
  assert.deepEqual(urls, ["wss://paper-api.alpaca.markets/stream"]);
  assert.equal(socket.binaryType, "arraybuffer");
  assert.equal(stream.connected, false);
  socket.authorize();
  await sleep(1);
  assert.deepEqual(socket.sent, [
    { action: "authenticate", data: { key_id: "key", secret_key: "secret" } },
    { action: "listen", data: { streams: ["trade_updates"] } },
  ]);
  assert.equal(stream.connected, true);
  assert.equal(reconciled, 1);
});

test("a lost connection is reopened and reconciled again", async (t) => {
  let reconciled = 0;
  const { stream, sockets } = start(t, { onReconnect: () => reconciled++ });
  sockets[0]!.authorize();
  await sleep(1);
  sockets[0]!.onclose?.();
  assert.equal(stream.connected, false);
  assert.equal(stream.lastError, "connection closed");
  await sleep(20);
  sockets[1]!.authorize();
  await sleep(1);
  assert.equal(stream.connected, true);
  assert.equal(stream.lastError, null);
  assert.equal(reconciled, 2);
});

test("a refused login is retried and visible", async (t) => {
  const { stream, sockets } = start(t);
  sockets[0]!.onopen?.();
  sockets[0]!.receive({ stream: "authorization", data: { status: "unauthorized", action: "authenticate" } });
  assert.equal(stream.lastError, "authentication refused");
  assert.equal(stream.connected, false);
  await sleep(20);
  assert.equal(sockets.length, 2);
});

test("trade updates reach the handler in order, also after one fails", async (t) => {
  const seen: string[] = [];
  const { stream, sockets } = start(t, {
    onTradeUpdate: async (update) => {
      if (update.event === "new") {
        await sleep(5);
        seen.push("new");
        throw new Error("boom");
      }
      seen.push(`${update.event} ${update.order.id} ${update.qty} ${update.price} ${update.timestamp}`);
    },
  });
  const socket = sockets[0]!;
  socket.authorize();
  socket.receive({ stream: "trade_updates", data: { event: "new", order: alpacaOrder() } });
  socket.receive({ stream: "trade_updates", data: {
    event: "fill", timestamp: "2026-12-01T10:00:00-05:00", price: "12.5", qty: "10", order: alpacaOrder(),
  } });
  await sleep(20);
  assert.deepEqual(seen, ["new", "fill o-1 10 12.5 2026-12-01T15:00:00Z"]);
  assert.equal(stream.lastError, "Handling a trade update failed: boom");
});

test("an unreadable trade update reconnects, so that it is reconciled", async (t) => {
  const { stream, sockets } = start(t);
  sockets[0]!.authorize();
  sockets[0]!.receive({ stream: "trade_updates", data: { event: "fill" } });
  assert.equal(stream.lastError, "unreadable trade update");
  assert.equal(sockets[0]!.closed, true);
  await sleep(20);
  assert.equal(sockets.length, 2);
});

test("a connection that stops answering is replaced", async (t) => {
  const { stream, sockets } = start(t, { keepaliveMs: 10 });
  sockets[0]!.authorize();
  await sleep(40);
  assert.ok(sockets.length >= 2);
  assert.equal(sockets[0]!.closed, true);
  assert.equal(stream.connected, false);
});

test("stop closes the socket and nothing runs or reconnects afterwards", async (t) => {
  let calls = 0;
  const { stream, sockets } = start(t, { onReconnect: () => calls++, onTradeUpdate: () => calls++ });
  const socket = sockets[0]!;
  socket.authorize();
  await sleep(1);
  socket.onclose?.(); // a retry is pending
  await stream.stop();
  socket.receive({ stream: "trade_updates", data: { event: "new", order: alpacaOrder() } });
  socket.onclose?.();
  await sleep(30);
  assert.equal(sockets.length, 1);
  assert.equal(socket.closed, true);
  assert.equal(stream.connected, false);
  assert.equal(calls, 1);
});

test("the stream address comes from the trading endpoint", () => {
  assert.equal(streamUrl("https://api.alpaca.markets"), "wss://api.alpaca.markets/stream");
  assert.throws(() => streamUrl("not a url"), /Invalid Alpaca trading URL/);
});
