/** Fills an empty account database so that every page of the cockpit has something to show in each state. */
import { toIso } from "../../src/clock.ts";
import { createEventLog } from "../../src/runtime/events.ts";
import type { OfficeDb } from "../../src/storage/office-db.ts";
import { priceAt } from "../market.ts";
import { seedBackup, seedBridge } from "./bridge.ts";
import { seedMarkets } from "./markets.ts";
import { seedOffice } from "./office.ts";
import { seedPortfolio } from "./portfolio.ts";

const MINUTE = 60_000;

/** What every part of the scenario needs: the database, instants before now and the invented prices. */
export type Seed = ReturnType<typeof seedContext>;

/** The helpers of one seeding. */
function seedContext(db: OfficeDb, now: Date) {
  /** The instant some minutes before now; negative minutes are in the future. */
  const date = (minutesAgo: number) => new Date(now.getTime() - minutesAgo * MINUTE);
  return {
    db,
    now,
    date,
    /** The same instant as the database stores it. */
    at: (minutesAgo: number) => toIso(date(minutesAgo)),
    /** The price of a ticker some minutes ago, moved by a factor and rounded to cents. */
    price: (ticker: string, minutesAgo = 0, factor = 1) =>
      Math.round(priceAt(ticker, date(minutesAgo).getTime()) * factor * 100) / 100,
  };
}

/** Writes the whole scenario, all or nothing. */
export function seedScenario(db: OfficeDb, now: Date = new Date()): void {
  const seed = seedContext(db, now);
  db.eventLog = createEventLog(db, () => now);
  db.transaction(() => {
    seedMarkets(seed);
    seedPortfolio(seed);
    seedOffice(seed);
    seedBridge(seed);
  });
  seedBackup(db);
}
