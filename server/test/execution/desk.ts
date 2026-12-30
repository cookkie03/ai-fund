/** Test harness: an order flow on an in-memory database and the fake broker. */
import assert from "node:assert/strict";

import { dec } from "../../src/decimal.ts";
import type { Clock } from "../../src/clock.ts";
import { orderDraft, type DraftText, type OrderDraft } from "../../src/execution/order-draft.ts";
import { createOrderFlow, submitAcceptedOrder, syncWithBroker } from "../../src/execution/order-flow.ts";
import type { Outcome, RiskContext } from "../../src/execution/order-types.ts";
import { createTradeManager, getOpenTrade } from "../../src/execution/trade-manager.ts";
import { createEventLog } from "../../src/runtime/events.ts";
import { openOfficeDb, type OfficeDb } from "../../src/storage/office-db.ts";
import { getOrder, type TradeRow } from "../../src/storage/office/orders.ts";
import { FakeBroker } from "../brokers/fake-broker.ts";

/** A test order draft. */
export function draftOf(fields: Partial<DraftText> = {}): OrderDraft {
  const sell = fields.side === "sell";
  return orderDraft({
    symbol: "AAPL", side: "buy", entry: "150", stop: sell ? null : "140", take_profit: sell ? null : "170",
    quantity: "10", risk_reward: sell ? null : "2", risk_amount: sell ? null : "100", notional: "1500", atr: null,
    ...fields,
  });
}
export const BUY = draftOf();

/** A test portfolio and market situation for the risk checks. */
export function context(over: Partial<RiskContext["portfolio"]> = {}): RiskContext {
  return {
    portfolio: {
      equity: dec(100000), cash: dec(50000), positions: new Map([["AAPL", dec(1500)]]),
      positionQuantities: new Map([["AAPL", dec(10)]]), sectorMap: new Map([["AAPL", "Tech"]]),
      openPositionsCount: 0, ...over,
    },
    limits: {
      maxRiskPerTrade: dec("0.01"), maxPositionSize: dec("0.20"), maxSectorExposure: dec("0.30"),
      maxOpenPositions: 30, minCashReserve: dec("0.05"), minRiskReward: dec("1.5"),
      earningsBlackoutTradingDays: 0, enabled: {},
    },
    conditions: { halted: false, today: "2026-06-01", nextEarningsDate: null, earningsDateUnreadable: false },
  };
}

/** A test broker position. */
export function position(symbol: string, qty: number) {
  return {
    symbol, qty, market_value: qty * 150, cost_basis: qty * 150, avg_entry_price: 150, current_price: 150,
    unrealized_pl: 0,
  };
}

/** Builds a test trading setup with a memory database and a fake broker. */
export function createDesk(options: { db?: OfficeDb; clock?: Clock; broker?: FakeBroker } = {}) {
  const db = options.db ?? openOfficeDb(":memory:");
  const events = createEventLog(db);
  db.eventLog = events;
  const broker = options.broker ?? new FakeBroker();
  broker.positions = [position("AAPL", 10)];
  const clock = options.clock ?? (() => new Date());
  const flow = createOrderFlow({ db, broker, trades: createTradeManager(db, broker, clock), clock });

  const desk = {
    db, broker, flow, events,
    /** Submits an order through the real flow. */
    send(draft: OrderDraft = BUY, clientOrderId?: string, ticker = draft.symbol): Promise<Outcome> {
      return submitAcceptedOrder(flow, {
        ticker, action: draft.side.toUpperCase(), draft, context: context(), clientOrderId,
      });
    },
    sell: (price: string) => desk.send(draftOf({ side: "sell", entry: price })),
    /** Buys AAPL, fills the order and syncs, so a trade is open. */
    async buy(entry = "150") {
      const bought = await desk.send(draftOf({ entry }));
      broker.fillOrder(bought.broker_order_id!);
      await syncWithBroker(flow);
      assert.ok(getOpenTrade(db, "AAPL"), "the buy did not open a trade");
      return bought;
    },
    /** A broker sync late enough to look at the stops again. */
    check(): Promise<number[]> {
      flow.stopsCheckedAt = null;
      return syncWithBroker(flow);
    },
    order: (id: number | Outcome | null) => getOrder(db, typeof id === "object" ? id!.order_id! : id)!,
    status: (outcome: Outcome) => getOrder(db, outcome.order_id!)!.status,
    lastTrade: () => db.get<TradeRow>("SELECT * FROM trades ORDER BY id DESC LIMIT 1")!,
    inbox: (kind: string) =>
      db.all<{ text: string }>("SELECT text FROM inbox WHERE kind = ? ORDER BY id", kind).map((row) => row.text),
    orderEvents: (orderId: number) =>
      db.all<{ event: string; detail_json: string }>(
        "SELECT event, detail_json FROM order_events WHERE order_id = ? ORDER BY id", orderId,
      ),
    eventNames: (orderId: number) => desk.orderEvents(orderId).map((row) => row.event),
    published: () => events.since(0),
  };
  return desk;
}

/** A broker method that fails like a network error until restored. */
export function breakMethod(broker: FakeBroker, name: keyof FakeBroker, message = "network down"): () => void {
  (broker as any)[name] = async () => {
    throw new Error(message);
  };
  return () => delete (broker as any)[name];
}
