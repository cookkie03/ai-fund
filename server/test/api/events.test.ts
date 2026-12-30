import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { serve } from "@hono/node-server";
import { QUEUE_LIMIT } from "../../src/api/events.ts";
import { createSession, createPassword, deleteSession, getUserId, SESSION_COOKIE_NAME } from "../../src/storage/auth.ts";
import { engine, PASSWORD, type FakeRuntime } from "./fixtures.ts";

/** Publishes a test event. */
const emit = (runtime: FakeRuntime, type = "test.event") =>
  runtime.events.append({ type, subject: "test", payload: { n: 1 }, actor: "test" });

/** Reads the stream until `done` says so or it ends. */
async function reader(response: Response) {
  assert.equal(response.status, 200);
  const chunks = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  return {
    /** Reads the stream until `done` is true or the stream ends. */
    async until(done: (text: string) => boolean) {
      while (!done(text)) {
        const chunk = await chunks.read();
        if (chunk.done) return { text, ended: true };
        text += decoder.decode(chunk.value);
      }
      return { text, ended: false };
    },
    cancel: () => chunks.cancel(),
  };
}
/** The event ids found in the stream text. */
const ids = (text: string) => [...text.matchAll(/^id: (\d+)$/gm)].map((match) => Number(match[1]));

test("replay then live: every event once, in order, also one written by a listener", async () => {
  const e = await engine();
  const runtime = e.runtimes[0]!;
  // Written while another event is being published: listeners hear it out of order.
  runtime.events.listen((event) => void (event.type === "test.cause" && emit(runtime, "test.effect")));
  emit(runtime);
  emit(runtime);
  const response = await e.call("/v1/events?after=0");
  assert.equal(response.headers.get("content-type"), "text/event-stream");
  const stream = await reader(response);
  const replay = await stream.until((text) => ids(text).length === 2);
  assert.match(replay.text, /id: 1\nevent: test.event\ndata: \{"n":1\}\n\n/);
  emit(runtime, "test.cause");
  emit(runtime);
  const { text } = await stream.until((text) => ids(text).length === 5);
  assert.deepEqual(ids(text), [1, 2, 3, 4, 5]);
  await stream.cancel();
});

test("Last-Event-ID and `after` say where to start; without them only new events come", async () => {
  const e = await engine();
  const runtime = e.runtimes[0]!;
  for (let n = 0; n < 3; n++) emit(runtime);
  const cases: [string, Record<string, string>, number[]][] = [
    ["/v1/events", { "last-event-id": "2" }, [3, 4]],
    ["/v1/events?after=1", { "last-event-id": "2" }, [2, 3, 4]],
    ["/v1/events", {}, [4]],
    ["/v1/events?after=999999999999999999999", {}, [4]],
  ];
  const streams = [];
  for (const [path, headers] of cases) streams.push(await reader(await e.call(path, { headers })));
  emit(runtime);
  for (const [index, stream] of streams.entries()) {
    const { text } = await stream.until((text) => ids(text).includes(4));
    assert.deepEqual(ids(text), cases[index]![2]);
    await stream.cancel();
  }
  assert.equal(runtime.listeners, 0);
  assert.equal((await e.call("/v1/events?after=abc")).status, 422);
  assert.equal((await e.call("/v1/events", { headers: { "last-event-id": "abc" } })).status, 422);
});

test("an idle stream sends a heartbeat", async () => {
  const e = await engine({ streamTimes: { heartbeatMs: 5, recheckMs: 60_000 } });
  const stream = await reader(await e.call("/v1/events"));
  const { text } = await stream.until((text) => text.includes(": ping\n\n"));
  assert.equal(ids(text).length, 0);
  await stream.cancel();
});

test("a client that leaves the queue full is disconnected and replays what it missed", async () => {
  const e = await engine();
  const runtime = e.runtimes[0]!;
  const slow = await reader(await e.call("/v1/events"));
  for (let n = 0; n <= QUEUE_LIMIT; n++) emit(runtime);
  assert.equal(runtime.listeners, 0);
  const { text, ended } = await slow.until(() => false);
  assert.ok(ended);
  const again = await reader(await e.call(`/v1/events?after=${ids(text).at(-1) ?? 0}`));
  const replay = await again.until((text) => ids(text).length === QUEUE_LIMIT + 1);
  assert.deepEqual(ids(replay.text), Array.from({ length: QUEUE_LIMIT + 1 }, (_, i) => i + 1));
  await again.cancel();
});

test("the stream closes after logout and after a restart of the account", async () => {
  for (const end of ["logout", "restart", "stop"]) {
    const e = await engine({ streamTimes: { heartbeatMs: 5, recheckMs: 0 } });
    createPassword(e.authStore, PASSWORD);
    const session = createSession(e.authStore, getUserId(e.authStore)!);
    const headers = { cookie: `${SESSION_COOKIE_NAME}=${session}` };
    const stream = await reader(await e.anonymous("/v1/events?after=0", { headers }));
    emit(e.runtimes[0]!);
    await stream.until((text) => text.includes("test.event"));
    if (end === "logout") deleteSession(e.authStore, session);
    else if (end === "restart") await e.supervisor.restart("acc_1");
    else await e.supervisor.stop("acc_1");
    assert.ok((await stream.until(() => false)).ended, end);
    assert.equal(e.runtimes[0]!.listeners, 0, end);
  }
});

test("a client that leaves is forgotten, also over a real connection; the read-only token may listen", async () => {
  const e = await engine();
  const runtime = e.runtimes[0]!;
  const server = serve({ fetch: e.app.fetch, port: 0, hostname: "127.0.0.1" });
  try {
    await new Promise((resolve) => server.once("listening", resolve));
    const { port } = server.address() as { port: number };
    const leave = new AbortController();
    const headers = { authorization: `Bearer ${e.readOnlyToken}` };
    // The headers must arrive before any event, or the browser would show "connecting".
    const response = await fetch(`http://127.0.0.1:${port}/v1/events`, { headers, signal: leave.signal });
    assert.equal(response.status, 200);
    assert.equal(runtime.listeners, 1);
    leave.abort();
    for (let i = 0; i < 100 && runtime.listeners > 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(runtime.listeners, 0);
  } finally {
    server.close();
  }
});

test("the browser listens to every event type the server writes", () => {
  const root = join(import.meta.dirname, "../../src");
  const sources = readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".ts"))
    .map((file) => readFileSync(join(root, file), "utf8"));
  const emitted = new Set(
    sources.flatMap((source) => [...source.matchAll(/\b(?:type:|emit\(|append\()\s*"([a-z_]+\.[a-z_]+)"/g)].map((m) => m[1]!)),
  );
  const sse = readFileSync(join(root, "../../frontend/src/lib/runtime/sse.ts"), "utf8").split("const EVENT_TYPES")[1]!;
  const listened = new Set([...sse.matchAll(/"([a-z_]+\.[a-z_]+)"/g)].map((match) => match[1]));
  assert.ok(emitted.has("order.created") && emitted.has("settings.updated"), "the scan works");
  assert.deepEqual([...emitted].filter((type) => !listened.has(type)).sort(), []);
});
