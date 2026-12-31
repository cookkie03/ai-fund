import assert from "node:assert/strict";
import { test } from "node:test";

import { dec } from "../../src/decimal.ts";
import {
  DraftNotViable, buildOrderDraft, defaultKEntry, draftHash, orderDraft, parseDraftJson, roundToCents,
  type DraftText, type OrderDraftInputs,
} from "../../src/execution/order-draft.ts";

const BUY: OrderDraftInputs = {
  symbol: "AAPL", side: "buy", currentPrice: "100", atr: "2", equity: "50000", riskFraction: "0.01",
  kEntry: "0.5", kStop: "2.0", kTp: "3.0",
};
const SELL: OrderDraftInputs = { ...BUY, symbol: "NVDA", side: "sell", kEntry: "1.0", positionQuantity: "50" };

test("the entry distance falls linearly with conviction", () => {
  const cases = [["0", "1"], ["1", "0.2"], ["0.5", "0.6"], ["0.25", "0.8"]] as const;
  for (const [conviction, expected] of cases) assert.equal(defaultKEntry(conviction).toString(), expected);
  for (const conviction of [-0.1, 1.05]) assert.throws(() => defaultKEntry(conviction), /conviction/);
});

test("prices are rounded to the cent, a half up", () => {
  assert.equal(roundToCents("10.005").toString(), "10.01");
  assert.equal(roundToCents("10.0049").toString(), "10");
});

test("a buy has entry, stop, target and a size from the risk budget", () => {
  const draft = buildOrderDraft({ ...BUY, symbol: " aapl ", side: "BUY" });
  assert.equal(draft.symbol, "AAPL");
  assert.equal(draft.side, "buy");
  assert.deepEqual(
    [draft.entry, draft.stop, draft.takeProfit, draft.quantity, draft.riskAmount, draft.riskReward, draft.notional]
      .map(String),
    ["99", "95", "105", "125", "500", "1.5", "12375"],
  );
  assert.deepEqual(draft.text, {
    symbol: "AAPL", side: "buy", entry: "99.00", stop: "95.00", take_profit: "105.00", quantity: "125",
    risk_reward: "1.5", risk_amount: "500.00", notional: "12375.00", atr: "2",
  });
});

test("the size is rounded down to whole shares", () => {
  const draft = buildOrderDraft({ ...BUY, equity: "1000", kEntry: "0" });
  assert.equal(draft.quantity.toString(), "2");
  assert.equal(draft.riskAmount!.toString(), "8");
});

test("a buy without a usable size or price is not viable", () => {
  const cases: Partial<OrderDraftInputs>[] = [
    { atr: "10", equity: "1000", kEntry: "0" }, // size 0
    { maxNotional: "0" }, // no room left
    { currentPrice: "1", atr: "2" }, // entry under zero
    { kStop: "60" }, // stop under zero
    { atr: "0.001", kStop: "1", kEntry: "0" }, // stop equal to the entry after rounding
    { atr: "0.001", kStop: "10", kTp: "1", kEntry: "0" }, // target equal to the entry after rounding
  ];
  for (const change of cases) assert.throws(() => buildOrderDraft({ ...BUY, ...change }), DraftNotViable);
});

test("the size never exceeds the notional cap", () => {
  const inputs = { ...BUY, currentPrice: "450", equity: "100000" };
  const uncapped = buildOrderDraft(inputs);
  const capped = buildOrderDraft({ ...inputs, maxNotional: "10000" });
  assert.ok(uncapped.notional.gt(10000));
  assert.ok(capped.notional.lte(10000));
  assert.equal(capped.quantity.toString(), dec(10000).div(capped.entry).floor().toString());
});

test("every price of a buy is in cents", () => {
  const draft = buildOrderDraft({
    ...BUY, currentPrice: "350.4137", atr: "3.1273", equity: "100000", riskFraction: "0.005",
    kEntry: "0.6", kStop: "1.5",
  });
  for (const price of [draft.entry, draft.stop!, draft.takeProfit!]) assert.ok(price.decimalPlaces() <= 2);
  assert.ok(draft.stop!.lt(draft.entry) && draft.entry.lt(draft.takeProfit!));
});

test("the default stop and target are 2 and 3 ATR", () => {
  const draft = buildOrderDraft({ ...BUY, kStop: undefined, kTp: undefined, kEntry: undefined });
  assert.deepEqual([draft.entry, draft.stop, draft.takeProfit].map(String), ["98", "94", "104"]);
});

test("a sell closes the position, above the price, without stop or target", () => {
  const draft = buildOrderDraft(SELL);
  assert.deepEqual([draft.entry, draft.quantity, draft.notional].map(String), ["102", "50", "5100"]);
  assert.deepEqual(
    [draft.stop, draft.takeProfit, draft.riskReward, draft.riskAmount, draft.atr],
    [null, null, null, null, null],
  );
  for (const positionQuantity of [null, undefined, "0"]) {
    assert.throws(() => buildOrderDraft({ ...SELL, positionQuantity }), /position/);
  }
});

test("invalid inputs are refused", () => {
  const cases: [Partial<OrderDraftInputs>, RegExp][] = [
    [{ symbol: "  " }, /symbol/],
    [{ side: "short" }, /side/],
    [{ currentPrice: "-1" }, /current_price/],
    [{ atr: "0" }, /atr/],
    [{ equity: "0" }, /equity/],
    [{ riskFraction: "0" }, /risk_fraction/],
    [{ riskFraction: "1.01" }, /risk_fraction/],
    [{ kEntry: "-1" }, /k_entry/],
    [{ kStop: "0" }, /k_stop/],
    [{ kTp: "0" }, /k_tp/],
    [{ positionQuantity: "-1" }, /position_quantity/],
    [{ atr: "NaN" }, /finite/],
  ];
  for (const [change, message] of cases) assert.throws(() => buildOrderDraft({ ...BUY, ...change }), message);
});

// Hashes computed by the engine that wrote the orders already in existing databases: they must never change.
test("the hash and the stored text are those of existing orders", () => {
  const cases: [OrderDraftInputs, Partial<DraftText>, string][] = [
    [
      { ...BUY, symbol: "Z", equity: "100000", kEntry: "0", kStop: "2", kTp: "3" },
      { risk_reward: "1.5", notional: "25000.00" },
      "57314ba7b9a265909e08980a69de7bd864a7606d1d1cf761ab6b314bd07f37ec",
    ],
    [
      {
        ...BUY, symbol: "aapl", currentPrice: "270.14451817", atr: "15.36420601", equity: "107637.0",
        kEntry: "0", kStop: "2", kTp: "3.0",
      },
      { risk_reward: "1.499837292547998698340383990" }, // 28 digits, the last zero included
      "876aeacd6ba0f61f281f128cf3aa5abf784ada139f2b118e31270821b5dfd032",
    ],
    [
      {
        ...SELL, symbol: "éni\x7f", currentPrice: "197.46182723", atr: "19.12", kEntry: "0.60",
        positionQuantity: "10.50",
      },
      { quantity: "10.50", notional: "2193.7650" },
      "a1ffa3dc77727d2f16e7efb13605d2156828e21af170b05f81a0e68c6f111532",
    ],
    [
      { ...BUY, symbol: "Z", equity: "100000", kEntry: "0", kStop: "2", kTp: "20" },
      { risk_reward: "10" },
      "01f1d0dca4a4590287b4be035d853016db495df98928908713e60285c5418a46",
    ],
  ];
  for (const [inputs, expected, hash] of cases) {
    const draft = buildOrderDraft(inputs);
    assert.deepEqual({ ...draft.text, ...expected }, draft.text);
    assert.equal(draftHash(draft), hash);
    // The same after a round trip through the database.
    assert.equal(draftHash(orderDraft(parseDraftJson(JSON.stringify(draft.text)))), hash);
  }
});

test("a different price gives a different hash", () => {
  assert.notEqual(draftHash(buildOrderDraft(BUY)), draftHash(buildOrderDraft({ ...BUY, currentPrice: "105" })));
});

test("a stored draft is decoded, a missing one is empty and a malformed one throws", () => {
  assert.deepEqual(parseDraftJson(null), {});
  assert.deepEqual(parseDraftJson(""), {});
  assert.deepEqual(parseDraftJson('{"stop":"95.5"}'), { stop: "95.5" });
  assert.throws(() => parseDraftJson("{not json"));
});

test("a value that is not a finite number is refused, never drafted", () => {
  const good = { symbol: "AAPL", side: "buy", currentPrice: "100", atr: "2", equity: "10000", riskFraction: "0.01" };
  buildOrderDraft(good);
  for (const name of ["currentPrice", "atr", "equity", "riskFraction", "kEntry", "kStop", "kTp", "maxNotional"]) {
    for (const value of [NaN, Infinity]) {
      assert.throws(() => buildOrderDraft({ ...good, [name]: value }), Error, `${name} ${value}`);
    }
  }
  for (const value of [NaN, Infinity]) {
    assert.throws(() => buildOrderDraft({ ...good, side: "sell", positionQuantity: value }), Error);
  }
});
