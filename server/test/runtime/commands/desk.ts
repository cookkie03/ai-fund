/** Test harness: the commands of one account on an office with a fake broker and a fixed clock. */
import { activeSettings } from "../../../src/config/settings-store.ts";
import assert from "node:assert/strict";

import { dec } from "../../../src/decimal.ts";
import { submitAcceptedOrder, syncWithBroker } from "../../../src/execution/order-flow.ts";
import { createExecute } from "../../../src/runtime/commands/execute.ts";
import type { CommandContext, CommandTable } from "../../../src/runtime/commands/table.ts";
import type { OfficeDb } from "../../../src/storage/office-db.ts";
import { getOpenTrade } from "../../../src/execution/trade-manager.ts";
import { BUY, context as riskContext, position } from "../../execution/desk.ts";
import { createTestOffice, NOW } from "../../workflows/office-desk.ts";

export { NOW };

/** Builds a test office and the commands that act on it. */
export function commandDesk(options: { db?: OfficeDb; bridge?: CommandTable; broker?: boolean } = {}) {
  const test = createTestOffice({ db: options.db });
  const { office, db, broker, events } = test;
  const calls: string[] = [];
  const context: CommandContext = {
    db,
    events,
    clock: office.flow.clock,
    env: {},
    settings: () => office.settings,
    marketData: office.marketData,
    office: options.broker === false ? null : office,
    applySettings: () => {
      office.settings = activeSettings(db);
      calls.push("applySettings");
    },
    refreshData: async (force, kinds) => {
      calls.push(`refreshData ${force} ${kinds}`);
      return { prices: "ok" };
    },
    refreshNews: async () => void calls.push("refreshNews"),
  };
  const execute = createExecute(context, options.bridge);
  let keys = 0;

  return {
    ...test,
    context,
    calls,
    execute,
    /** Runs a command with a new key, as the cockpit does. */
    run: (name: string, payload: unknown = {}, actor = "cockpit") =>
      execute(name, payload, actor, `key-${++keys}`),
    /** An open AAPL trade of 10 shares bought at 150, stop 140, target 170. */
    async buy() {
      broker.positions = [position("AAPL", 10)];
      broker.market_prices.set("AAPL", dec(150));
      const bought = await submitAcceptedOrder(office.flow, {
        ticker: "AAPL", action: "BUY", draft: BUY, context: riskContext(),
      });
      broker.fillOrder(bought.broker_order_id!);
      await syncWithBroker(office.flow);
      assert.ok(getOpenTrade(db, "AAPL"), "the buy did not open a trade");
    },
    count: (table: string) => db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)!.n,
    types: () => events.since(0).map((event) => event.type),
  };
}
