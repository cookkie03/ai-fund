/** Alpaca's trade update WebSocket: authenticates, listens, reconnects with backoff and asks to reconcile. */
import { z } from "zod";
import { parseIso, toIso } from "../clock.ts";
import { dec } from "../decimal.ts";
import { errorText, logger } from "../log.ts";
import { orderSchema } from "./alpaca.ts";
import type { TradeUpdate } from "./types.ts";

const log = logger("brokers.alpaca-stream");

/** The part of the standard `WebSocket` the stream uses; tests pass a fake. */
export type StreamSocket = {
  binaryType: string;
  send(text: string): void;
  close(): void;
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: (() => void) | null;
  onclose: (() => void) | null;
};

export type TradeUpdateStream = {
  readonly connected: boolean;
  /** Why the last connection or update failed; null after a healthy connection. */
  readonly lastError: string | null;
  start(): void;
  /** Ends the stream for good and waits for the callback that is running. */
  stop(): Promise<void>;
};

export type StreamOptions = {
  apiKey: string;
  secretKey: string;
  tradingUrl: string;
  onTradeUpdate?: (update: TradeUpdate) => unknown;
  onReconnect?: () => unknown;
  backoffInitialMs?: number;
  backoffMaxMs?: number;
  keepaliveMs?: number;
  openSocket?: (url: string) => StreamSocket;
};

const messageSchema = z.object({ stream: z.string().optional(), data: z.record(z.string(), z.unknown()) });
const amount = z.union([z.string().min(1), z.number()]).nullish().transform((v) => (v == null ? null : dec(v)));
const updateSchema = z.object({
  event: z.string().min(1),
  timestamp: z.string().nullish().transform((v) => (v ? toIso(parseIso(v)) : null)),
  price: amount,
  qty: amount,
  order: orderSchema,
});

const LISTEN = JSON.stringify({ action: "listen", data: { streams: ["trade_updates"] } });

/** Same host as the trading endpoint, on the `/stream` path: the address is not guessed from the account type. */
export function streamUrl(tradingUrl: string): string {
  const host = URL.canParse(tradingUrl) ? new URL(tradingUrl).hostname : "";
  if (!host) throw new Error("Invalid Alpaca trading URL");
  return `wss://${host}/stream`;
}

/** The trade update stream of one account; `onReconnect` runs after every new connection. */
export function alpacaTradeUpdateStream(options: StreamOptions): TradeUpdateStream {
  const url = streamUrl(options.tradingUrl);
  const initial = options.backoffInitialMs ?? 1_000;
  const maximum = options.backoffMaxMs ?? 30_000;
  // Also the time a new connection has to be authorized.
  const keepaliveMs = options.keepaliveMs ?? 30_000;
  const openSocket = options.openSocket ?? ((address) => new WebSocket(address) as unknown as StreamSocket);

  let running = false;
  let connected = false;
  let lastError: string | null = null;
  let socket: StreamSocket | null = null;
  let backoff = initial;
  let retryTimer: NodeJS.Timeout | undefined;
  let watchdog: NodeJS.Timeout | undefined;
  let silent = false; // nothing received since the last check
  let callbacks: Promise<unknown> = Promise.resolve();

  /** Callbacks run one at a time, in arrival order, so a later update never overtakes an earlier one. */
  function queue(what: string, callback: () => unknown): void {
    callbacks = callbacks.then(async () => {
      if (!running) return;
      try {
        await callback();
      } catch (error) {
        lastError = `${what} failed: ${errorText(error)}`;
        log.error(`${what} failed`, error);
      }
    });
  }

  /** Closes the current socket, if any, and stops the watchdog. */
  function close(): void {
    clearInterval(watchdog);
    const old = socket;
    socket = null;
    connected = false;
    old?.close();
  }

  /** Abandons the current connection and opens another after the backoff. */
  function drop(reason: string): void {
    close();
    lastError = reason;
    log.error(`Alpaca stream disconnected: ${reason}. Retrying in ${backoff / 1000}s`);
    retryTimer = setTimeout(open, backoff);
    backoff = Math.min(backoff * 2, maximum);
  }

  /** Handles one message from the broker; reconnects when it cannot be read. */
  function receive(data: unknown): void {
    const text = typeof data === "string" ? data : new TextDecoder().decode(data as ArrayBuffer);
    let message: z.output<typeof messageSchema>;
    try {
      message = messageSchema.parse(JSON.parse(text));
    } catch {
      drop("unreadable message"); // it could have been a fill: reconnect and reconcile
      return;
    }
    silent = false;
    if (message.stream === "listening") {
      backoff = initial;
    } else if (message.stream === "trade_updates") {
      backoff = initial;
      const update = updateSchema.safeParse(message.data);
      if (!update.success) {
        log.warning("Unreadable trade update", update.error);
        drop("unreadable trade update");
        return;
      }
      queue("Handling a trade update", () => options.onTradeUpdate?.(update.data));
    } else if (message.data.status === "authorized") {
      socket?.send(LISTEN);
      connected = true;
      lastError = null;
      queue("Broker reconciliation", () => options.onReconnect?.());
    } else if (message.data.status === "unauthorized") {
      drop("authentication refused");
    }
  }

  /** Opens a new socket and starts the authentication. */
  function open(): void {
    let current: StreamSocket;
    try {
      current = openSocket(url);
    } catch (error) {
      log.warning("Opening the broker stream failed", error);
      drop("the connection could not be opened");
      return;
    }
    socket = current;
    silent = true;
    current.binaryType = "arraybuffer"; // the trading stream sends binary frames
    // Events of an abandoned socket are ignored.
    current.onopen = () => {
      if (socket !== current) return;
      current.send(
        JSON.stringify({ action: "authenticate", data: { key_id: options.apiKey, secret_key: options.secretKey } }),
      );
    };
    current.onmessage = (event) => {
      if (socket === current) receive(event.data);
    };
    current.onerror = () => {
      if (socket === current) drop("connection error");
    };
    current.onclose = () => {
      if (socket === current) drop("connection closed");
    };
    // Node's WebSocket sends no pings: asking to listen again is answered, so silence means a dead connection.
    watchdog = setInterval(() => {
      if (silent) {
        drop("no answer from the broker");
        return;
      }
      silent = true;
      current.send(LISTEN);
    }, keepaliveMs);
  }

  return {
    /** True once the broker accepted our keys on the current socket. */
    get connected() {
      return connected;
    },
    /** The latest connection problem, or null. */
    get lastError() {
      return lastError;
    },
    /** Connects to the broker stream; does nothing if already started. */
    start() {
      if (running) return;
      running = true;
      backoff = initial;
      open();
    },
    /** Closes the stream and waits for the callbacks still running. */
    async stop() {
      running = false;
      clearTimeout(retryTimer);
      close();
      await callbacks;
    },
  };
}
