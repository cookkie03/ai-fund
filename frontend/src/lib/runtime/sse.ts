/** The live stream of the events of the program. */

/** One event: `data` is its payload. */
export type RuntimeEvent = { id: number; type: string; data: Record<string, unknown> };

export type StreamStatus = "connecting" | "open" | "reconnecting" | "closed";

type Options = {
  url: (after: number | null) => string;
  /** Last event id already applied; the stream replays everything after it. */
  initialAfter: number | null;
  onEvent: (event: RuntimeEvent) => void;
  onStatus: (status: StreamStatus) => void;
};

/**
 * SSE subscription with replay. The browser's EventSource resends `Last-Event-ID` on its own
 * reconnects; after an error we close it and reopen with `?after=<last id>` and backoff,
 * so no event is lost or applied twice.
 */
export function subscribeEvents({ url, initialAfter, onEvent, onStatus }: Options): () => void {
  let lastId = initialAfter;
  let source: EventSource | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let attempt = 0;
  let stopped = false;

  /** Passes on an event, unless it was already applied before a reconnection. */
  const handle = (message: MessageEvent<string>) => {
    const id = Number(message.lastEventId);
    if (lastId !== null && id <= lastId) return;
    lastId = id;
    onEvent({ id, ...(JSON.parse(message.data) as Omit<RuntimeEvent, "id">) });
  };

  /** Opens the stream; after a failure it tries again, waiting a little longer each time. */
  const open = () => {
    if (stopped) return;
    onStatus(attempt === 0 ? "connecting" : "reconnecting");
    source = new EventSource(url(lastId));
    source.onopen = () => {
      attempt = 0;
      onStatus("open");
    };
    source.onmessage = handle;
    source.onerror = () => {
      source?.close();
      source = null;
      if (stopped) return;
      attempt += 1;
      onStatus("reconnecting");
      const delay = Math.min(15_000, 500 * 2 ** Math.min(attempt, 5));
      timer = setTimeout(open, delay);
    };
  };

  open();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    source?.close();
    onStatus("closed");
  };
}
