/** The broker contract of the engine: the plain data it exchanges, its errors and the `Broker` interface. */
import type { Decimal } from "../decimal.ts";

export type Side = "buy" | "sell";

export type OrderStatusFilter = "open" | "closed" | "all";

/** The money of the account. It has no account number: agents read it as it is. */
export type Account = { equity: number; cash: number; buying_power: number };

/** An open position, in the shape stored in portfolio snapshots; a short has a negative `qty`. */
export type Position = {
  symbol: string;
  qty: number;
  market_value: number;
  cost_basis: number;
  avg_entry_price: number | null;
  current_price: number | null;
  unrealized_pl: number | null;
};

/** One order at the broker; a bracket or OCO carries its other orders in `legs`. Times are UTC ISO text. */
export type Order = {
  id: string;
  client_order_id: string;
  symbol: string | null;
  asset_class: string | null;
  side: string | null;
  order_type: string | null;
  order_class: string | null;
  status: string;
  quantity: Decimal | null;
  notional: Decimal | null;
  filled_quantity: Decimal;
  limit_price: Decimal | null;
  stop_price: Decimal | null;
  average_fill_price: Decimal | null;
  submitted_at: string | null;
  filled_at: string | null;
  updated_at: string | null;
  /** Set when this order was moved: the id of the order that took its place. */
  replaced_by: string | null;
  legs: Order[];
};

/** A change of an order, from the trade update stream or rebuilt by a reconciliation. */
export type TradeUpdate = {
  event: string;
  timestamp: string | null;
  /** Price and shares of this execution only; the order carries its average price and total. */
  price: Decimal | null;
  qty: Decimal | null;
  order: Partial<Order>;
  exit_reason?: string;
};

/** Shares sold at the broker: "target" is the limit of a protected position. */
export type Sale = { quantity: Decimal; price: Decimal; filled_at: string; kind: "stop" | "target" | "other" };

/** Stops and targets working at the broker for one ticker, whoever placed them. */
export type LiveExits = {
  stop_quantity: Decimal;
  stop: Decimal | null; // the lowest one: the risk is never shown smaller than it is
  target: Decimal | null;
};

export type BracketRequest = {
  client_order_id: string;
  symbol: string;
  side: Side;
  qty: Decimal;
  limit_price: Decimal;
  take_profit: Decimal;
  stop_loss: Decimal;
};

/** A sale decided by the user, with the protection to put back on the shares that remain. */
export type CloseRequest = {
  client_order_id: string;
  symbol: string;
  qty: Decimal;
  order_type: "market" | "limit";
  limit_price: Decimal | null;
  bracket_order_id: string | null;
  residual_qty: Decimal;
  residual_stop: Decimal | null;
  residual_target: Decimal | null;
};

export type CloseResult = {
  broker_order_id: string | null; // null when refused
  /** "filled" if executed at once, "submitted" when the fill comes later, "rejected" when nothing was sold. */
  status: "submitted" | "filled" | "rejected";
  fill_price: Decimal | null;
  filled_qty: Decimal | null;
  /** New protective order for the shares that remain: all of them after a refusal. */
  residual_order_id: string | null;
  reason?: string; // why it was refused
};

/** A broker call that failed; `status` is the HTTP status when the broker answered. */
export class BrokerError extends Error {
  status: number | null;
  code: string | null;

  constructor(message: string, status: number | null = null, code: string | null = null) {
    super(message);
    this.name = new.target.name;
    this.status = status;
    this.code = code;
  }
}

/** The broker said no: nothing was created or changed. */
export class BrokerRejected extends BrokerError {}

/** Timeout, network, rate limit, server error or unreadable answer: the outcome is unknown. */
export class BrokerUnavailable extends BrokerError {}

/**
 * Everything the engine asks a broker. Every method rejects with `BrokerError` when the broker cannot be
 * read: an empty answer always means "there is nothing", never "the read failed".
 */
export interface Broker {
  getAccount(): Promise<Account>;
  getPositions(): Promise<Position[]>;
  /** A limited window of orders, newest first, legs nested; `limit` 1 to 500, default 100 and "open". */
  getOrders(query?: { status?: OrderStatusFilter; limit?: number }): Promise<Order[]>;
  /** Working orders, legs listed on their own. */
  getOpenOrders(symbol?: string): Promise<Order[]>;
  /** One order with its legs; null only when the broker answers "not found". */
  getOrder(brokerOrderId: string): Promise<Order | null>;
  /** The order with this client id; null only when the broker answers "not found". */
  findByClientId(clientOrderId: string): Promise<Order | null>;
  /** Sends a GTC bracket order and returns the broker order id. */
  submitBracket(request: BracketRequest): Promise<string>;
  /** Cancels the legs of the bracket, sells, and protects the remaining shares with an OCO order. */
  closePosition(request: CloseRequest): Promise<CloseResult>;
  /** Moves the stop of a bracket or OCO order. */
  moveStop(brokerOrderId: string, stop: Decimal): Promise<void>;
  /** Moves the take profit and returns the id of the new take-profit order. */
  moveTakeProfit(brokerOrderId: string, takeProfit: Decimal): Promise<string>;
  cancel(brokerOrderId: string): Promise<void>;
  /** Shares protected by the live stop of a bracket or OCO order. */
  liveStopQuantity(brokerOrderId: string): Promise<Decimal>;
  /** Working stops and targets of the whole account, by ticker. */
  liveExits(): Promise<Map<string, LiveExits>>;
  /** Sells of a ticker already executed, whoever placed them. */
  finishedSells(symbol: string): Promise<Sale[]>;
  isMarketOpen(): Promise<boolean>;
}
