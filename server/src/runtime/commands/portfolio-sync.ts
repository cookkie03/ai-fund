/** Aligns orders and the portfolio snapshot with the broker; used by `reconcile_broker` and the sync job. */
import type { LiveExits, Position } from "../../brokers/types.ts";
import { toIso } from "../../clock.ts";
import { dec } from "../../decimal.ts";
import { syncWithBroker, trailStop } from "../../execution/order-flow.ts";
import type { OrderFlow } from "../../execution/order-types.ts";
import { logger } from "../../log.ts";
import { insertPortfolioSnapshot, latestPortfolioSnapshot } from "../../storage/office/versions.ts";
import type { RuntimeEventLog } from "../events.ts";

const log = logger("runtime.portfolio-sync");

/** Feeds each held position's broker price to the trailing stop of its open trade. */
async function trailStops(flow: OrderFlow, positions: Position[]): Promise<void> {
  const open = new Set(
    flow.db.all<{ ticker: string }>("SELECT ticker FROM trades WHERE closed_ts IS NULL")
      .map((row) => row.ticker.toUpperCase()),
  );
  for (const { symbol, current_price: price } of positions) {
    if (!open.has(symbol.toUpperCase()) || price === null || !(price > 0)) continue;
    try {
      await trailStop(flow, symbol, price);
    } catch (error) {
      // One ticker's failure must not stop the others (code standards 3.4).
      log.error(`Trailing stop update failed for ${symbol}`, error);
    }
  }
}

/** The position with the stop and target working at the broker; the stop only when it covers every share. */
function withLiveExits(position: Position, exits: LiveExits | undefined) {
  if (!exits) return position;
  const covered = exits.stop !== null && exits.stop_quantity.gte(dec(position.qty || 0));
  return {
    ...position,
    stop_price: covered ? exits.stop!.toNumber() : null,
    target_price: exits.target?.toNumber() ?? null,
  };
}

/** A copy with its keys in order, so that equal positions give equal text. */
const sortedKeys = (row: object) =>
  Object.fromEntries(Object.entries(row).sort(([a], [b]) => (a < b ? -1 : 1)));

/**
 * Syncs the orders, then writes a snapshot and tells the cockpit only when something changed: it runs every few
 * seconds. It throws when the broker cannot be read, so an old portfolio is never replaced by an empty one.
 */
export async function syncPortfolio(
  deps: { events: RuntimeEventLog }, flow: OrderFlow, actor: string,
): Promise<{ orders_synced: number; portfolio_synced: boolean }> {
  const { db } = flow;
  const changed = await syncWithBroker(flow);
  const [account, positions] = await Promise.all([flow.broker.getAccount(), flow.broker.getPositions()]);
  await trailStops(flow, positions);

  const { equity, cash } = account;
  if (!Number.isFinite(equity) || !Number.isFinite(cash)) throw new Error("The broker account is unreadable");
  const shown = positions.map((p) => sortedKeys(withLiveExits(p, flow.liveExits.get(p.symbol.toUpperCase()))));
  const positionsJson = JSON.stringify(shown);

  /** An amount rounded to cents as text, for comparing two amounts. */
  const cents = (value: number) => dec(value).toDecimalPlaces(2).toString();
  const last = latestPortfolioSnapshot(db);
  const same = last !== null && cents(Number(last.equity)) === cents(equity) &&
    cents(Number(last.cash)) === cents(cash) && last.positions_json === positionsJson;
  if (!changed.length && same) return { orders_synced: 0, portfolio_synced: false };

  const ts = toIso(flow.clock());
  db.transaction(() => {
    insertPortfolioSnapshot(db, { equity, cash, positions: positionsJson, ts });
    deps.events.append({
      type: "portfolio.synced",
      subject: "portfolio",
      payload: { ts, equity, cash, positions_count: shown.length },
      actor,
    });
  });
  return { orders_synced: changed.length, portfolio_synced: true };
}
