/** Alpaca over its REST API: the one place that knows how Alpaca writes accounts, positions and orders. */
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { toIso, parseIso } from "../clock.ts";
import { Decimal, dec } from "../decimal.ts";
import { errorText, logger } from "../log.ts";
import { BrokerRejected, BrokerUnavailable } from "./types.ts";
import type { Account, Broker, BrokerError, LiveExits, Order, Position, Sale } from "./types.ts";

const log = logger("brokers.alpaca");

export type AlpacaCredentials = { apiKey: string; secretKey: string; tradingUrl: string };

/** The keys and endpoint of an account environment; a missing value is an empty string. */
export function alpacaCredentials(env: Record<string, string | undefined>): AlpacaCredentials {
  return {
    apiKey: (env.ALPACA_API_KEY || env.APCA_API_KEY_ID || "").trim(),
    secretKey: (env.ALPACA_SECRET_KEY || env.APCA_API_SECRET_KEY || "").trim(),
    tradingUrl: (env.ALPACA_TRADING_URL || "").trim(),
  };
}

const amount = z.union([z.string().min(1), z.number()]).transform((value) => dec(value));
const optionalAmount = amount.nullish().transform((value) => value ?? null);
const optionalText = z.string().nullish().transform((value) => value || null);
const optionalTime = z.string().nullish().transform((value) => (value ? toIso(parseIso(value)) : null));

const accountSchema = z.object({ equity: amount, cash: amount, buying_power: amount });

const positionSchema = z.object({
  symbol: z.string().min(1),
  qty: amount,
  avg_entry_price: amount,
  current_price: optionalAmount,
  market_value: optionalAmount,
  unrealized_pl: optionalAmount,
});

const orderFields = z.object({
  id: z.string().min(1),
  client_order_id: z.string(),
  symbol: optionalText,
  asset_class: optionalText,
  side: optionalText,
  type: optionalText,
  order_type: optionalText,
  order_class: optionalText,
  status: z.string().min(1),
  qty: optionalAmount,
  notional: optionalAmount,
  filled_qty: amount,
  limit_price: optionalAmount,
  stop_price: optionalAmount,
  filled_avg_price: optionalAmount,
  submitted_at: optionalTime,
  filled_at: optionalTime,
  updated_at: optionalTime,
  replaced_by: optionalText,
});
type RawOrder = z.input<typeof orderFields> & { legs?: RawOrder[] | null };

/** One Alpaca order as our `Order`; the trade update stream carries the same object. */
export const orderSchema: z.ZodType<Order, RawOrder> = orderFields
  .extend({ legs: z.lazy(() => z.array(orderSchema)).nullish() })
  .transform(({ type, order_type, qty, filled_qty, filled_avg_price, legs, ...same }) => ({
    ...same,
    order_type: type ?? order_type,
    quantity: qty,
    filled_quantity: filled_qty,
    average_fill_price: filled_avg_price,
    legs: legs ?? [],
  }));

const submittedSchema = z.object({ id: z.string().min(1) });
const clockSchema = z.object({ is_open: z.boolean() });

// Order statuses after which a sell protects nothing any more.
const FINISHED = ["filled", "canceled", "expired", "rejected", "replaced"];
// 4xx answers that do not say whether the request was carried out.
const UNKNOWN_OUTCOME = [408, 409, 425, 429];

/** The broker's error answer as a typed error; only its message and code are kept, never the rest of the body. */
function failure(status: number, body: string): BrokerError {
  let message = "";
  let code: string | null = null;
  try {
    const answer = JSON.parse(body) as { message?: unknown; code?: unknown };
    if (typeof answer.message === "string") message = `: ${answer.message.slice(0, 300)}`;
    if (answer.code != null) code = String(answer.code);
  } catch {
    // Not JSON (a proxy page): the status alone says what happened.
  }
  if (status >= 400 && status < 500 && !UNKNOWN_OUTCOME.includes(status)) {
    return new BrokerRejected(`Broker rejected the request (HTTP ${status})${message}`, status, code);
  }
  return new BrokerUnavailable(`Broker unavailable (HTTP ${status})${message}`, status, code);
}

/** Parses an answer; one that cannot be read leaves the outcome unknown. */
function read<T>(schema: z.ZodType<T, any>, answer: unknown): T {
  try {
    return schema.parse(answer);
  } catch (error) {
    log.warning("Unreadable broker answer", error);
    throw new BrokerUnavailable("Broker answer unreadable");
  }
}

/** The id as one path segment. An empty one would turn "cancel this order" into "cancel all orders". */
function orderPath(id: string): string {
  if (!/^[\w-]+$/.test(id)) throw new Error("Invalid broker order id");
  return `/v2/orders/${id}`;
}

type Call = { query?: Record<string, string>; body?: unknown };

/** The HTTP side of one account: authentication, timeout, typed errors and one retry of reads. */
function connect(credentials: AlpacaCredentials, timeoutMs: number, retryDelayMs: number) {
  const { apiKey, secretKey, tradingUrl } = credentials;
  // fetch quotes an invalid header value in its error: refuse such a key here, without showing it.
  if (![apiKey, secretKey].every((key) => /^[\x21-\x7e]+$/.test(key))) {
    throw new Error("Both Alpaca credentials are required, without spaces");
  }
  const base = tradingUrl.trim().replace(/\/+$/, "").replace(/\/v2$/, "");
  if (!base) throw new Error("Alpaca trading URL is required");
  if (!/^https?:\/\/[^/]/.test(base) || !URL.canParse(base)) throw new Error("Invalid Alpaca trading URL");

  /** Sends one request to the broker and returns the JSON; throws BrokerUnavailable or the broker's refusal. */
  async function once(method: string, path: string, { query, body }: Call): Promise<unknown> {
    const search = query ? `?${new URLSearchParams(query)}` : "";
    let response: Response;
    let text: string;
    try {
      response = await fetch(`${base}${path}${search}`, {
        method,
        headers: {
          "APCA-API-KEY-ID": apiKey,
          "APCA-API-SECRET-KEY": secretKey,
          ...(body ? { "content-type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : null,
        redirect: "error", // a redirect would take the keys to another host
        signal: AbortSignal.timeout(timeoutMs),
      });
      text = await response.text();
    } catch (error) {
      // The original text names the broker address, and agents read errors in their chats: only the log has it.
      const cause = error instanceof Error && error.cause ? ` (${errorText(error.cause)})` : "";
      log.warning(`Broker connection failed: ${method} ${path}${cause}`, error);
      throw new BrokerUnavailable(`Broker unreachable (${error instanceof Error ? error.name : "Error"})`);
    }
    if (!response.ok) throw failure(response.status, text);
    if (!text) return null; // a cancel answers 204 with no body
    try {
      return JSON.parse(text);
    } catch {
      throw new BrokerUnavailable("Broker answer unreadable", response.status);
    }
  }

  return {
    /** Reads from the broker, retrying once after a temporary failure. */
    async get(path: string, query?: Record<string, string>): Promise<unknown> {
      try {
        return await once("GET", path, { query });
      } catch (error) {
        const passing =
          error instanceof BrokerUnavailable &&
          (error.status === null || error.status === 429 || error.status >= 500);
        if (!passing) throw error;
        await sleep(retryDelayMs);
        return once("GET", path, { query });
      }
    },
    // Never retried: a second POST could be a second order.
    post: (path: string, body: unknown) => once("POST", path, { body }),
    patch: (path: string, body: unknown) => once("PATCH", path, { body }),
    delete: (path: string) => once("DELETE", path, {}),
  };
}

/** The position as stored in portfolio snapshots, with the values the broker leaves out computed. */
function position(raw: z.output<typeof positionSchema>): Position {
  const qty = raw.qty.toNumber();
  const entry = raw.avg_entry_price.toNumber();
  const price = raw.current_price?.toNumber() ?? null;
  const marketValue = raw.market_value?.toNumber() ?? (price === null ? 0 : price * qty);
  return {
    symbol: raw.symbol.toUpperCase(),
    qty,
    market_value: marketValue,
    cost_basis: entry * qty,
    avg_entry_price: entry,
    current_price: price,
    unrealized_pl: raw.unrealized_pl?.toNumber() ?? null,
  };
}

/** Adds up the working sell orders into the stop and target of each ticker. */
function exitsByTicker(orders: Order[]): Map<string, LiveExits> {
  const all = new Map<string, Order>(); // by id: a leg may be listed alone and inside its parent
  for (const order of orders) for (const one of [order, ...order.legs]) all.set(one.id, one);
  const exits = new Map<string, LiveExits>();
  for (const order of all.values()) {
    if (order.side !== "sell" || FINISHED.includes(order.status)) continue;
    if (!order.symbol) throw new BrokerUnavailable("Broker answer unreadable: sell order without symbol");
    const symbol = order.symbol.toUpperCase();
    const known = exits.get(symbol) ?? { stop_quantity: new Decimal(0), stop: null, target: null };
    if (order.stop_price) {
      const left = (order.quantity ?? new Decimal(0)).minus(order.filled_quantity);
      const lowest = known.stop ? Decimal.min(known.stop, order.stop_price) : order.stop_price;
      exits.set(symbol, { ...known, stop_quantity: known.stop_quantity.plus(left), stop: lowest });
    } else if (order.limit_price) {
      const target = known.target ? Decimal.min(known.target, order.limit_price) : order.limit_price;
      exits.set(symbol, { ...known, target });
    }
  }
  return exits;
}

/** An executed sell order as a sale. */
function sale(order: Order & { filled_at: string }): Sale {
  if (!order.average_fill_price) throw new BrokerUnavailable("Broker answer unreadable: fill without price");
  let kind: Sale["kind"] = "other";
  if (order.stop_price) kind = "stop";
  else if (order.order_class === "bracket" || order.order_class === "oco") kind = "target";
  return { quantity: order.filled_quantity, price: order.average_fill_price, filled_at: order.filled_at, kind };
}

const ENDED = ["canceled", "expired", "rejected", "replaced"];

/** The broker of one Alpaca account; the endpoint and the keys say which account, paper or live. */
export function alpacaBroker(
  credentials: AlpacaCredentials,
  options: { timeoutMs?: number; retryDelayMs?: number; cancelPollMs?: number } = {},
): Broker {
  const api = connect(credentials, options.timeoutMs ?? 30_000, options.retryDelayMs ?? 1_000);
  const { cancelPollMs = 200 } = options;
  // Latest leg of each moved bracket, by bracket id and kind: saves one request for each past move.
  const movedLegs = new Map<string, string>();

  /** The broker orders that match the query. */
  async function orderList(query: Record<string, string>): Promise<Order[]> {
    return read(z.array(orderSchema), await api.get("/v2/orders", query));
  }

  /** One order, or null when the broker answers 404. */
  async function findOrder(path: string, query: Record<string, string>): Promise<Order | null> {
    try {
      return read(orderSchema, await api.get(path, query));
    } catch (error) {
      if (error instanceof BrokerRejected && error.status === 404) return null;
      throw error;
    }
  }

  /** The broker order with this id and its legs, or null. */
  const getOrder = (id: string) => findOrder(orderPath(id), { nested: "true" });

  /** The broker order with this id; throws when it cannot be read. */
  async function orderById(id: string): Promise<Order> {
    return read(orderSchema, await api.get(orderPath(id)));
  }

  /** A moved leg is a new order: follow it, the replaced one can no longer change. */
  async function latest(leg: Order): Promise<Order> {
    while (leg.replaced_by) leg = await orderById(leg.replaced_by);
    return leg;
  }

  /** The latest stop-loss or take-profit order of a bracket or OCO; null when it has none. */
  async function findLeg(parentId: string, kind: "stop" | "tp"): Promise<Order | null> {
    const movedId = movedLegs.get(`${parentId} ${kind}`);
    if (movedId !== undefined) return latest(await orderById(movedId));
    const parent = await getOrder(parentId);
    if (!parent) return null;
    // The parent of an OCO is its take profit.
    const orders = parent.order_class === "oco" ? [...parent.legs, parent] : parent.legs;
    const leg = orders.find((one) => (kind === "stop") === (one.order_type ?? "").includes("stop"));
    return leg ? latest(leg) : null;
  }

  /** The id of the stop or target order attached to a parent order; throws when there is none. */
  async function legId(parentId: string, kind: "stop" | "tp"): Promise<string> {
    const leg = await findLeg(parentId, kind);
    if (!leg) throw new Error(`leg ${kind} not found for order ${parentId}`);
    return leg.id;
  }

  /** Changes a leg; Alpaca answers with a new order, whose id is remembered and returned. */
  async function moveLeg(parentId: string, kind: "stop" | "tp", change: object): Promise<string> {
    const answer = await api.patch(orderPath(await legId(parentId, kind)), change);
    const movedId = read(submittedSchema, answer).id;
    movedLegs.set(`${parentId} ${kind}`, movedId);
    return movedId;
  }

  /** Cancels the order with this id. */
  const cancel = async (id: string) => {
    await api.delete(orderPath(id));
  };

  /**
   * Waits until a cancelled order is over: before that Alpaca refuses to sell the same shares again. False when
   * it was executed instead, so its shares are already sold.
   */
  async function endsUnfilled(id: string): Promise<boolean> {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      try {
        const { status } = await orderById(id);
        if (status === "filled") return false;
        if (ENDED.includes(status)) return true;
      } catch (error) {
        log.warning(`Cancelled order ${id} unreadable, going on with the close`, error);
        return true;
      }
      await sleep(cancelPollMs);
    }
    log.warning(`Order ${id} still not cancelled, going on with the close`);
    return true;
  }

  /** Sends a new order to the broker and returns its id. */
  const submit = async (order: object) => read(submittedSchema, await api.post("/v2/orders", order)).id;

  return {
    /** The account's equity, cash and buying power. */
    async getAccount(): Promise<Account> {
      const account = read(accountSchema, await api.get("/v2/account"));
      return {
        equity: account.equity.toNumber(),
        cash: account.cash.toNumber(),
        buying_power: account.buying_power.toNumber(),
      };
    },

    /** The positions open at the broker. */
    async getPositions() {
      return read(z.array(positionSchema), await api.get("/v2/positions")).map(position);
    },

    /** The latest broker orders with this status; throws on a bad status or limit. */
    async getOrders({ status = "open", limit = 100 } = {}) {
      if (!["open", "closed", "all"].includes(status)) throw new Error("status must be open, closed or all");
      if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
        throw new Error("limit must be an integer between 1 and 500");
      }
      return orderList({ status, limit: String(limit), nested: "true", direction: "desc" });
    },

    // Without a limit Alpaca lists 50 orders only, and a missing one would read as "no open bracket".
    getOpenOrders: (symbol) => orderList({ status: "open", limit: "500", ...(symbol ? { symbols: symbol } : {}) }),

    getOrder,

    findByClientId: (clientOrderId) =>
      findOrder("/v2/orders:by_client_order_id", { client_order_id: clientOrderId }),

    submitBracket: (request) =>
      submit({
        symbol: request.symbol,
        qty: request.qty.toString(),
        side: request.side,
        type: "limit",
        time_in_force: "gtc", // also for the stop and the target: they protect until cancelled
        limit_price: request.limit_price.toString(),
        order_class: "bracket",
        take_profit: { limit_price: request.take_profit.toString() },
        stop_loss: { stop_price: request.stop_loss.toString() },
        client_order_id: request.client_order_id,
      }),

    /** Sells a position: cancels its stop and target, sells, then protects the shares that are left. */
    async closePosition(request) {
      const { client_order_id, symbol, qty, residual_qty, residual_stop, residual_target } = request;
      if (request.bracket_order_id) {
        for (const kind of ["stop", "tp"] as const) {
          let id: string | null = null;
          try {
            id = await legId(request.bracket_order_id, kind);
            await cancel(id);
          } catch (error) {
            // 404/422: the leg is gone or no longer cancelable (closed by its OCO sibling).
            if (!(error instanceof BrokerRejected && (error.status === 404 || error.status === 422))) throw error;
          }
          if (id && !(await endsUnfilled(id))) {
            return {
              broker_order_id: null, status: "rejected", fill_price: null, filled_qty: null, residual_order_id: null,
              reason: `The ${kind === "stop" ? "stop" : "target"} of the position was executed first`,
            };
          }
        }
      }
      const sell = { symbol, side: "sell" };
      /** Protects shares with a new stop and target; null when there is nothing to protect them with. */
      const protect = async (shares: Decimal): Promise<string | null> => {
        if (!shares.gt(0) || !residual_stop || !residual_target) return null;
        return submit({
          ...sell,
          qty: shares.toString(),
          type: "limit",
          time_in_force: "gtc",
          order_class: "oco",
          limit_price: residual_target.toString(),
          take_profit: { limit_price: residual_target.toString() },
          stop_loss: { stop_price: residual_stop.toString() },
          client_order_id: `${client_order_id}-res`,
        });
      };
      let sellId: string;
      try {
        sellId = await submit({
          ...sell,
          qty: qty.toString(),
          time_in_force: "day",
          ...(request.order_type === "limit"
            ? { type: "limit", limit_price: String(request.limit_price) }
            : { type: "market" }),
          client_order_id,
        });
      } catch (error) {
        // Refused: nothing was sold, but the stop is already gone. Any other failure may have sold.
        if (!(error instanceof BrokerRejected)) throw error;
        const restored = await protect(qty.plus(residual_qty));
        if (!restored) throw error;
        return {
          broker_order_id: null, status: "rejected", fill_price: null, filled_qty: null,
          residual_order_id: restored, reason: error.message,
        };
      }
      const residualId = await protect(residual_qty);
      return {
        broker_order_id: sellId,
        status: "submitted",
        fill_price: null,
        filled_qty: null,
        residual_order_id: residualId,
      };
    },

    /** Moves the stop of a bracket order to a new price. */
    async moveStop(id, stop) {
      await moveLeg(id, "stop", { stop_price: stop.toString() });
    },

    moveTakeProfit: (id, takeProfit) => moveLeg(id, "tp", { limit_price: takeProfit.toString() }),

    cancel,

    /** How many shares the stop still protects; 0 when it is gone or filled. */
    async liveStopQuantity(id) {
      const stop = await findLeg(id, "stop");
      // A filled stop did its job: the trade is about to close, it is not a missing stop.
      if (!stop || ["canceled", "expired", "rejected"].includes(stop.status)) return new Decimal(0);
      if (!stop.quantity) throw new BrokerUnavailable("Broker answer unreadable: stop without quantity");
      return stop.quantity;
    },

    /** The stop and target orders still open, grouped by ticker. */
    async liveExits() {
      return exitsByTicker(await orderList({ status: "open", nested: "true", limit: "500" }));
    },

    /** The sales of a symbol that were executed. */
    async finishedSells(symbol) {
      // Not nested: each leg of a bracket is listed on its own.
      const orders = await orderList({ status: "closed", symbols: symbol, side: "sell", limit: "500" });
      return orders
        .filter((o): o is Order & { filled_at: string } => o.side === "sell" && o.filled_quantity.gt(0) && !!o.filled_at)
        .map(sale);
    },

    /** True when the market is open now. */
    async isMarketOpen() {
      return read(clockSchema, await api.get("/v2/clock")).is_open;
    },
  };
}
