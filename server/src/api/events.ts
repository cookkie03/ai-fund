/** `GET /events`: the server-sent event stream, replayed from `Last-Event-ID` or `?after=`. */
import { Hono, type Context } from "hono";
import type { AccountRuntime } from "../runtime/types.ts";
import { fail } from "./auth.ts";
import type { Resolve } from "./commands.ts";

/** Events a client may leave unread before it is disconnected; it reconnects and replays them. */
export const QUEUE_LIMIT = 100;

export type StreamTimes = { heartbeatMs: number; recheckMs: number };
const TIMES: StreamTimes = { heartbeatMs: 15_000, recheckMs: 15_000 };

const encoder = new TextEncoder();

/**
 * The events after `after` (or from now on), read from the log in id order, so none is lost or repeated.
 * The listener only says that there is something new. `alive` is asked from time to time: false ends the stream.
 */
function eventStream(runtime: AccountRuntime, after: number | null, alive: () => boolean, times: StreamTimes) {
  const lastId = runtime.db.get<{ id: number }>("SELECT COALESCE(MAX(id), 0) AS id FROM events")!.id;
  let sent = after === null ? lastId : Math.min(after, lastId);
  const unread = new Set<number>();
  let checkedAt = Date.now();
  let open = true;
  /** Ends the current wait for events; does nothing while nobody is waiting. */
  let wake = () => {};
  /** Stops listening for events; does nothing until the stream has started. */
  let unlisten = () => {};

  /** Forgets the client: after this the stream is never written again. */
  function release(): void {
    open = false;
    unlisten();
    wake();
  }

  /** True when a new event arrived, false when the heartbeat is due. */
  const waitForEvent = () =>
    new Promise<boolean>((resolve) => {
      /** Ends the wait: true when an event woke it, false when the time ran out. */
      const done = (woken: boolean) => {
        clearTimeout(timer);
        wake = () => {};
        resolve(woken);
      };
      const timer = setTimeout(done, times.heartbeatMs, false);
      wake = () => done(true);
    });

  return new ReadableStream<Uint8Array>(
    {
      /** Starts listening for new events; a client that falls too far behind is disconnected. */
      start(controller) {
        unlisten = runtime.events.listen((event) => {
          if (!open) return; // an event published from inside another can still reach a released client
          unread.add(event.id);
          if (unread.size <= QUEUE_LIMIT) return wake();
          release();
          controller.close();
        });
      },

      /** Sends the client the next events, or a ping when none arrive; closes when access is no longer allowed. */
      async pull(controller) {
        while (open) {
          if (Date.now() - checkedAt >= times.recheckMs) {
            checkedAt = Date.now();
            if (!alive()) {
              release();
              controller.close();
              return;
            }
          }
          const events = runtime.events.since(sent, QUEUE_LIMIT);
          if (events.length > 0) {
            const text = events
              .map((e) => `id: ${e.id}\ndata: ${JSON.stringify({ type: e.type, data: e.payload })}\n\n`)
              .join("");
            sent = events.at(-1)!.id;
            for (const event of events) unread.delete(event.id);
            controller.enqueue(encoder.encode(text));
            return;
          }
          if (!(await waitForEvent()) && open) {
            controller.enqueue(encoder.encode(": ping\n\n"));
            return;
          }
        }
      },

      cancel: release,
    },
    // Nothing is read from the log before the client asks for it.
    { highWaterMark: 0 },
  );
}

/** The event route; `allowed` says whether the request may still read (logout, expiry, password reset). */
export function eventRoutes(resolve: Resolve, allowed: (c: Context) => boolean, times: StreamTimes = TIMES): Hono {
  const app = new Hono();

  app.get("/events", (c) => {
    const start = c.req.query("after") ?? (c.req.header("last-event-id") || undefined);
    if (start !== undefined && !/^\s*[+-]?\d+\s*$/.test(start)) {
      throw fail(422, "The event to start from must be a number");
    }
    const after = start === undefined ? null : Math.min(Number(start), Number.MAX_SAFE_INTEGER);
    const runtime = resolve(c);

    // A restarted account has a new log: the client must reconnect to it.
    const alive = () => {
      if (!allowed(c)) return false;
      try {
        return resolve(c) === runtime;
      } catch {
        return false; // the account stopped
      }
    };
    return c.body(eventStream(runtime, after, alive, times), 200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
    });
  });

  return app;
}
