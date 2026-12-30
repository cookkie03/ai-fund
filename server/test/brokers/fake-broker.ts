/** An in-memory broker for tests: brackets, fills, moves and closes without network. */
import { BrokerRejected } from "../../src/brokers/types.ts";
import type {
  Account, BracketRequest, Broker, CloseRequest, CloseResult, LiveExits, Order, OrderStatusFilter, Position, Sale,
} from "../../src/brokers/types.ts";
import { Decimal } from "../../src/decimal.ts";

/** An order of the fake: the bracket keeps its stop and target on itself. */
export type FakeOrder = Order & { take_profit: Decimal | null; stop_loss: Decimal | null };

const WORKING = ["open", "submitted"];

/** Alpaca's answer to a price with more than two decimals. */
function refuseFractionsOfACent(...prices: (Decimal | null)[]): void {
  for (const price of prices) {
    if (price && price.decimalPlaces() > 2) {
      throw new BrokerRejected(`invalid price ${price}: sub-penny increment`, 422);
    }
  }
}

/** A test order with default values. */
function order(fields: Partial<FakeOrder> & Pick<FakeOrder, "id" | "client_order_id" | "symbol" | "side">): FakeOrder {
  return {
    asset_class: "us_equity", order_type: "limit", order_class: null, status: "submitted", quantity: null,
    notional: null, filled_quantity: new Decimal(0), limit_price: null, stop_price: null,
    average_fill_price: null, submitted_at: null, filled_at: null, updated_at: null, replaced_by: null,
    legs: [], take_profit: null, stop_loss: null, ...fields,
  };
}

export class FakeBroker implements Broker {
  market_open = true;
  account: Account = { equity: 100000, cash: 50000, buying_power: 50000 };
  positions: Position[] = [];
  history: Order[] = []; // what getOrders answers
  orders = new Map<string, FakeOrder>();
  client_map = new Map<string, string>(); // client order id -> broker order id
  cancelled_orders: string[] = [];
  modified_stops: [string, Decimal][] = [];
  modified_take_profits: [string, Decimal][] = [];
  market_prices = new Map<string, Decimal>();
  closed_positions: { symbol: string; qty: Decimal; price: Decimal }[] = [];
  take_profit_legs = new Map<string, string>(); // bracket id -> live take-profit order id
  hand_placed = new Map<string, LiveExits>();
  hand_sold = new Map<string, Sale[]>();
  refuse_closes = ""; // the reason: closes are refused and the shares protected again
  #counter = 0;

  /** A new fake order id. */
  #nextId(prefix = "b_ord"): string {
    this.#counter += 1;
    return `${prefix}_${String(this.#counter).padStart(4, "0")}`;
  }

  /** The fake order with this id; throws when unknown. */
  #existing(id: string): FakeOrder {
    const found = this.orders.get(id);
    if (!found) throw new Error(`Broker order ${id} not found`);
    return found;
  }

  /** The fake account. */
  async getAccount(): Promise<Account> {
    return this.account;
  }

  /** The fake positions. */
  async getPositions(): Promise<Position[]> {
    return this.positions;
  }

  /** The fake order history. */
  async getOrders(_query?: { status?: OrderStatusFilter; limit?: number }): Promise<Order[]> {
    return this.history;
  }

  /** The fake orders still working, optionally for one symbol. */
  async getOpenOrders(symbol?: string): Promise<FakeOrder[]> {
    return [...this.orders.values()].filter(
      (o) => WORKING.includes(o.status) && (symbol === undefined || o.symbol === symbol),
    );
  }

  /** The fake order with this id, or null. */
  async getOrder(id: string): Promise<FakeOrder | null> {
    return this.orders.get(id) ?? null;
  }

  /** The fake order with this client id, or null. */
  async findByClientId(clientOrderId: string): Promise<FakeOrder | null> {
    return this.orders.get(this.client_map.get(clientOrderId) ?? "") ?? null;
  }

  /** Creates a fake bracket buy; the same client id gives the same order. */
  async submitBracket(request: BracketRequest): Promise<string> {
    const known = this.client_map.get(request.client_order_id);
    if (known) return known;
    refuseFractionsOfACent(request.limit_price, request.take_profit, request.stop_loss);
    const id = this.#nextId();
    this.orders.set(id, order({
      id, client_order_id: request.client_order_id, symbol: request.symbol, side: request.side,
      order_class: "bracket", quantity: request.qty, limit_price: request.limit_price,
      take_profit: request.take_profit, stop_loss: request.stop_loss,
    }));
    this.client_map.set(request.client_order_id, id);
    return id;
  }

  /** Moves the stop of a fake order. */
  async moveStop(id: string, stop: Decimal): Promise<void> {
    const bracket = this.#existing(id);
    refuseFractionsOfACent(stop);
    bracket.stop_loss = stop;
    this.modified_stops.push([id, stop]);
  }

  /** Like Alpaca: the old take-profit order becomes "replaced" and a new one takes its place. */
  async moveTakeProfit(id: string, takeProfit: Decimal): Promise<string> {
    const bracket = this.#existing(id);
    refuseFractionsOfACent(takeProfit);
    bracket.take_profit = takeProfit;
    this.modified_take_profits.push([id, takeProfit]);
    const legId = this.#nextId("b_leg");
    const old = this.orders.get(this.take_profit_legs.get(id) ?? "");
    if (old) old.status = "replaced";
    this.orders.set(legId, order({
      id: legId, client_order_id: `broker-${legId}`, symbol: bracket.symbol, side: "sell",
      quantity: bracket.quantity, limit_price: takeProfit,
    }));
    this.take_profit_legs.set(id, legId);
    return legId;
  }

  /** Cancels a fake order and remembers it. */
  async cancel(id: string): Promise<void> {
    this.#existing(id).status = "cancelled";
    this.cancelled_orders.push(id);
  }

  /** Sells at once at the limit or at `market_prices`; the remaining shares get a new protective order. */
  async closePosition(request: CloseRequest): Promise<CloseResult> {
    const { symbol, qty, client_order_id, bracket_order_id, residual_qty } = request;
    const price = request.order_type === "limit" && request.limit_price
      ? request.limit_price
      : this.market_prices.get(symbol);
    if (!price) throw new Error(`No market price for ${symbol}`);
    const bracket = this.orders.get(bracket_order_id ?? "");
    if (bracket) {
      bracket.status = "cancelled";
      this.cancelled_orders.push(bracket.id);
      const leg = this.orders.get(this.take_profit_legs.get(bracket.id) ?? "");
      if (leg) leg.status = "cancelled";
      this.take_profit_legs.delete(bracket.id);
    }
    // After the cancel: the bracket is already gone when a price is refused.
    refuseFractionsOfACent(request.limit_price, request.residual_stop, request.residual_target);
    if (this.refuse_closes) {
      const id = this.#nextId();
      const all = qty.plus(residual_qty);
      this.orders.set(id, order({
        id, client_order_id: `${client_order_id}-res`, symbol, side: "sell", status: "filled", quantity: all,
        filled_quantity: all, take_profit: request.residual_target, stop_loss: request.residual_stop,
      }));
      return {
        broker_order_id: null, status: "rejected", fill_price: null, filled_qty: null, residual_order_id: id,
        reason: this.refuse_closes,
      };
    }
    const sellId = this.#nextId();
    const filled = { status: "filled", limit_price: price, average_fill_price: price };
    this.orders.set(sellId, order({
      ...filled, id: sellId, client_order_id, symbol, side: "sell", quantity: qty, filled_quantity: qty,
    }));
    this.client_map.set(client_order_id, sellId);
    let residualId: string | null = null;
    if (residual_qty.gt(0)) {
      residualId = this.#nextId();
      this.orders.set(residualId, order({
        ...filled, id: residualId, client_order_id: `${client_order_id}-res`, symbol, side: "buy",
        quantity: residual_qty, filled_quantity: residual_qty,
        take_profit: request.residual_target, stop_loss: request.residual_stop,
      }));
    }
    this.closed_positions.push({ symbol, qty, price });
    return {
      broker_order_id: sellId, status: "filled", fill_price: price, filled_qty: qty, residual_order_id: residualId,
    };
  }

  /** All the shares bought, until the bracket is cancelled or its stop expires. */
  async liveStopQuantity(id: string): Promise<Decimal> {
    const bracket = this.#existing(id);
    return bracket.status === "filled" && bracket.stop_loss ? bracket.filled_quantity : new Decimal(0);
  }

  /** Only the stops placed by hand; those of the brackets are in `liveStopQuantity`. */
  async liveExits(): Promise<Map<string, LiveExits>> {
    return new Map(this.hand_placed);
  }

  /** The sales made "by hand" for a symbol. */
  async finishedSells(symbol: string): Promise<Sale[]> {
    return this.hand_sold.get(symbol) ?? [];
  }

  /** Whether the fake market is open. */
  async isMarketOpen(): Promise<boolean> {
    return this.market_open;
  }

  /** Test helper: the order is executed, by default in full at its limit price. */
  fillOrder(id: string, price?: Decimal.Value, qty?: Decimal.Value): FakeOrder {
    const filled = this.#existing(id);
    filled.status = "filled";
    filled.filled_quantity = qty === undefined ? (filled.quantity ?? new Decimal(0)) : new Decimal(qty);
    filled.average_fill_price = price === undefined ? filled.limit_price : new Decimal(price);
    return filled;
  }
}
