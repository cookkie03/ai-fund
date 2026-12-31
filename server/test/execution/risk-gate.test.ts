import assert from "node:assert/strict";
import { test } from "node:test";
import type { Account, Position } from "../../src/brokers/types.ts";
import { Decimal, dec } from "../../src/decimal.ts";
import {
  checkRiskPerTrade, evaluateRiskGate, type GateConditions, type GateLimits, type GateOrder, type GatePortfolio,
  gateOrder, HALT_REASON, readGatePortfolio, RULE_KEYS, tradingDaysBetween,
} from "../../src/execution/risk-gate.ts";
import { openOfficeDb } from "../../src/storage/office-db.ts";

type OrderText = Partial<Record<"quantity" | "entry" | "stop" | "takeProfit", string>> &
  Partial<Pick<GateOrder, "symbol" | "side" | "sector">>;

// Buy 10 AAPL at 100, stop 95, target 110: reward / risk 2.
function order(change: OrderText = {}): GateOrder {
  const { quantity = "10", entry = "100", stop = "95", takeProfit = "110", ...rest } = change;
  return {
    symbol: "AAPL", side: "buy", sector: "Technology", ...rest,
    quantity: dec(quantity), entry: dec(entry), stop: dec(stop), takeProfit: dec(takeProfit),
  };
}

/** A map of names to exact amounts. */
const money = (values: Record<string, string>) => new Map(Object.entries(values).map(([k, v]) => [k, dec(v)]));
/** A test portfolio. */
const portfolio = (change: Partial<GatePortfolio> = {}): GatePortfolio => ({
  equity: dec(100000), cash: dec(50000), positions: new Map(), positionQuantities: new Map(), sectorMap: new Map(),
  openPositionsCount: 0, ...change,
});
/** Test risk limits. */
const limits = (change: Partial<GateLimits> = {}): GateLimits => ({
  maxRiskPerTrade: dec("0.01"), maxPositionSize: dec("0.10"), maxSectorExposure: dec("0.30"), maxOpenPositions: 30,
  minCashReserve: dec("0.05"), minRiskReward: dec("1.5"), earningsBlackoutTradingDays: 0, enabled: {}, ...change,
});
// 2026-11-16 is a Monday.
const conditions = (change: Partial<GateConditions> = {}): GateConditions => ({
  halted: false, today: "2026-11-16", nextEarningsDate: null, earningsDateUnreadable: false, ...change,
});

type Case = {
  order?: OrderText;
  portfolio?: Partial<GatePortfolio>;
  limits?: Partial<GateLimits>;
  conditions?: Partial<GateConditions>;
};
/** The reasons the risk check gives for this case. */
const reasons = (c: Case) =>
  evaluateRiskGate(order(c.order), portfolio(c.portfolio), limits(c.limits), conditions(c.conditions)).reasons;

const small = { equity: dec(10000) };
const twoDays = { earningsBlackoutTradingDays: 2 };
const full = { openPositionsCount: 30 };

// [name, input, expected reason or null when the order must pass]
const boundaries: [string, Case, RegExp | null][] = [
  ["clean order", {}, null],
  ["halt blocks a buy", { conditions: { halted: true } }, /halted/],
  ["sell without a position", { order: { side: "sell" } }, /No short allowed: no open position for symbol AAPL/],
  ["sell of the whole position", { order: { side: "sell" }, portfolio: { positionQuantities: money({ AAPL: "10" }) } }, null],
  ["sell of more than held", { order: { side: "sell", quantity: "10.01" }, portfolio: { positionQuantities: money({ AAPL: "10" }) } },
    /Sell quantity 10.01 exceeds held position 10 for symbol AAPL/],
  ["earnings in 2 days", { limits: twoDays, conditions: { nextEarningsDate: "2026-11-18" } },
    /earnings date 2026-11-18 is within 2 trading days \(limit: <= 2\)/],
  ["earnings in 3 days", { limits: twoDays, conditions: { nextEarningsDate: "2026-11-19" } }, null],
  ["earnings do not block a sell", {
    order: { side: "sell" }, portfolio: { positionQuantities: money({ AAPL: "10" }) }, limits: twoDays,
    conditions: { nextEarningsDate: "2026-11-18", earningsDateUnreadable: true },
  }, null],
  ["earnings unreadable", { limits: twoDays, conditions: { earningsDateUnreadable: true } }, /could not be read/],
  ["embargo off by default", { conditions: { nextEarningsDate: "2026-11-16", earningsDateUnreadable: true } }, null],
  ["29 open positions", { order: { symbol: "NEW" }, portfolio: { openPositionsCount: 29 } }, null],
  ["30 open positions", { order: { symbol: "NEW" }, portfolio: full }, /Max open positions reached \(30 >= 30\)/],
  ["adding to a position", { portfolio: { ...full, positions: money({ AAPL: "5000" }) } }, null],
  ["risk at the limit", { portfolio: small, order: { stop: "90", takeProfit: "120" } }, null],
  ["risk over the limit", { portfolio: small, order: { quantity: "10.01", stop: "90", takeProfit: "120" } },
    /Risk per trade 100.1 exceeds maximum allowed 100 \(1% equity\)/],
  ["position at the limit", { portfolio: small }, null],
  ["position over the limit", { portfolio: small, order: { quantity: "10.01" } },
    /Position value 1001 for AAPL exceeds maximum allowed 1000 \(10% equity\)/],
  ["held plus new at the limit", { portfolio: { ...small, positions: money({ AAPL: "400" }) }, order: { quantity: "6" } }, null],
  ["held plus new over", { portfolio: { ...small, positions: money({ AAPL: "400" }) }, order: { quantity: "6.01" } },
    /Position value 1001/],
  ["sector at the limit", {
    portfolio: { ...small, positions: money({ MSFT: "2000" }), sectorMap: new Map([["MSFT", "Technology"]]) },
  }, null],
  ["sector over the limit", {
    order: { quantity: "10.01" },
    portfolio: { ...small, positions: money({ MSFT: "2000" }), sectorMap: new Map([["MSFT", "Technology"]]) },
  }, /Sector exposure for 'Technology' would reach 3001, exceeding maximum allowed 3000 \(30% equity\)/],
  ["cash at the reserve", { portfolio: { ...small, cash: dec(1500) } }, null],
  ["cash under the reserve", { portfolio: { ...small, cash: dec(1499) } },
    /Cash after order \(499\) falls below required cash reserve 500 \(5% equity\)/],
  ["reward / risk at 1.5", { order: { stop: "90", takeProfit: "115" } }, null],
  ["reward / risk 1.4999 rounds to 1.50", { order: { stop: "90", takeProfit: "114.999" } }, null],
  ["reward / risk 1.494", { order: { stop: "90", takeProfit: "114.94" } }, /ratio 1.49 is below minimum 1.5/],
  ["stop at the entry", { order: { stop: "100" } }, /Invalid stop: stop 100 must be strictly below entry 100/],
  ["target at the entry", { order: { takeProfit: "100" } }, /Invalid take_profit/],
];

test("every rule at its boundary", async (t) => {
  for (const [name, input, expected] of boundaries) {
    await t.test(name, () => {
      const found = reasons(input);
      if (expected === null) return assert.deepEqual(found, []);
      assert.ok(found.some((reason) => expected.test(reason)), `${expected} not in ${JSON.stringify(found)}`);
    });
  }
});

test("all the reasons are listed, in the order of the rules", () => {
  const found = reasons({
    order: { quantity: "50", stop: "90", takeProfit: "105" },
    portfolio: { equity: dec(10000), cash: dec(500) },
    conditions: { halted: true },
  });
  assert.equal(found.length, 6);
  assert.equal(found[0], HALT_REASON);
  assert.match(found[1]!, /^Risk per trade/);
  assert.match(found[2]!, /^Position value/);
  assert.match(found[3]!, /^Sector exposure/);
  assert.match(found[4]!, /^Cash after order/);
  assert.match(found[5]!, /^Risk\/Reward/);
});

test("a switched-off rule does not block, and the halt has no switch", () => {
  const off = Object.fromEntries([...RULE_KEYS, "rule.system_halt.enabled"].map((key) => [key, false]));
  const bad = { quantity: "5000", stop: "90", takeProfit: "101" };
  assert.deepEqual(reasons({ order: bad, limits: { enabled: off } }), []);
  assert.deepEqual(reasons({ order: { side: "sell" }, limits: { enabled: off } }), []);
  assert.deepEqual(reasons({ limits: { enabled: off }, conditions: { halted: true } }), [HALT_REASON]);
});

test("changed limits change the verdict", () => {
  const wider = { maxRiskPerTrade: dec("0.02"), maxPositionSize: dec("0.20") };
  assert.deepEqual(reasons({ portfolio: small, order: { quantity: "15", stop: "90", takeProfit: "120" }, limits: wider }), []);
});

test("the risk-per-trade check alone, for a widened stop", () => {
  const wide = order({ quantity: "500", stop: "50", takeProfit: "101" });
  assert.equal(checkRiskPerTrade(wide, portfolio(), limits()).reasons.length, 1);
  assert.ok(checkRiskPerTrade(wide, portfolio(), limits({ enabled: { "rule.risk_per_trade.enabled": false } })).allowed);
  assert.ok(checkRiskPerTrade(order(), portfolio(), limits()).allowed);
});

test("an unusable input is refused, never judged", () => {
  assert.throws(() => gateOrder(order({ symbol: " " })), /symbol/);
  assert.throws(() => gateOrder(order({ quantity: "0" })), /quantity and entry/);
  assert.throws(() => gateOrder(order({ stop: "-1" })), /stop must be positive/);
  assert.throws(() => gateOrder(order({ takeProfit: "0" })), /take_profit/);
  assert.throws(() => reasons({ order: { entry: "0" } }));
  assert.throws(() => reasons({ portfolio: { equity: dec(0) } }), /equity must be positive/);
  assert.throws(() => reasons({ portfolio: { cash: new Decimal("NaN") } }), /not a number/);
  assert.throws(() => reasons({ portfolio: { positions: new Map([["MSFT", new Decimal("NaN")]]) } }), /not a number/);
  assert.throws(() => reasons({ limits: { maxPositionSize: new Decimal("NaN") } }), /not a number/);
  assert.throws(() => reasons({ limits: { maxOpenPositions: Number.NaN } }), /not a number/);
});

test("trading days between two dates skip the weekend", () => {
  assert.equal(tradingDaysBetween("2026-11-16", "2026-11-18"), 2);
  assert.equal(tradingDaysBetween("2026-11-20", "2026-11-23"), 1);
  assert.equal(tradingDaysBetween("2026-11-20", "2026-11-24"), 2);
  assert.equal(tradingDaysBetween("2026-11-16", "2026-11-16"), 0);
  assert.equal(tradingDaysBetween("2026-11-18", "2026-11-16"), 0);
});

test("the portfolio is read from broker and DB, and any failure throws", async () => {
  const db = openOfficeDb(":memory:");
  db.run("INSERT INTO securities (symbol, name, sector) VALUES ('MSFT', 'Microsoft', 'Technology')");
  const account: Account = { equity: 100000, cash: 40000, buying_power: 40000 };
  const position = { symbol: "msft", qty: 5, market_value: 2000 } as Position;
  const broker = { getAccount: async () => account, getPositions: async () => [position] };

  const read = await readGatePortfolio(db, broker);
  assert.equal(read.equity.toString(), "100000");
  assert.equal(read.positions.get("MSFT")?.toString(), "2000");
  assert.equal(read.positionQuantities.get("MSFT")?.toString(), "5");
  assert.equal(read.sectorMap.get("MSFT"), "Technology");
  assert.equal(read.openPositionsCount, 1);

  /** A broker call that fails. */
  const down = async () => { throw new Error("broker down"); };
  await assert.rejects(readGatePortfolio(db, { ...broker, getAccount: down }), /broker down/);
  await assert.rejects(readGatePortfolio(db, { ...broker, getPositions: down }), /broker down/);
  await assert.rejects(readGatePortfolio(db, { ...broker, getAccount: async () => ({ ...account, equity: Number.NaN }) }));
  const noValue = { ...position, market_value: null as unknown as number };
  await assert.rejects(readGatePortfolio(db, { ...broker, getPositions: async () => [noValue] }));
  db.exec("DROP TABLE securities");
  await assert.rejects(readGatePortfolio(db, broker), /securities/);
});
