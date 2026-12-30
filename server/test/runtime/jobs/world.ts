/** Test harness of the alert and news jobs: an office in memory, a real data cache and fake vendors. */
import { createDataCache, type Feeds } from "../../../src/data/cache.ts";
import type { PriceBar } from "../../../src/data/contracts.ts";
import type { JobContext } from "../../../src/runtime/jobs/job.ts";
import type { OfficeDb } from "../../../src/storage/office-db.ts";
import type { MarketData } from "../../../src/tools/market-data.ts";
import { fakeMarketData } from "../../tools/fakes.ts";
import { createTestOffice } from "../../workflows/office-desk.ts";

/** An office whose clock is `time.now` and whose vendors are the given feeds. */
export function jobWorld(options: {
  now: Date; feeds?: Partial<Feeds>; marketData?: Partial<MarketData>; db?: OfficeDb;
}) {
  const desk = createTestOffice({
    now: options.now, db: options.db, marketData: { ...fakeMarketData(), ...options.marketData },
  });
  const cache = createDataCache({
    db: desk.db,
    account: () => ({ settings: {}, credentials: {} }),
    clock: desk.office.flow.clock,
    settings: () => desk.office.settings,
    feeds: {
      /** No test asks for the issuers' other share classes. */
      companies: async () => [],
      ...options.feeds,
    },
  });
  const context: JobContext = { db: desk.db, office: desk.office, cache, events: desk.events };
  /** The queued tasks of one source, oldest first. */
  const tasks = (source: string) =>
    desk.db.all<{ agent: string; chat: string; reason: string; data_json: string; when_ts: string }>(
      "SELECT agent, chat, reason, data_json, when_ts FROM scheduled_tasks WHERE source = ? ORDER BY id", source,
    );
  return { ...desk, context, tasks };
}

/** A bar as a vendor gives it; the fake feed adds symbol, size and source. */
export type VendorBar = Pick<PriceBar, "ts" | "o" | "h" | "l" | "c" | "v">;

/** The price feed of a vendor that answers with what `bars` returns. */
export function priceFeed(bars: (symbol: string, interval: string) => VendorBar[]): Feeds["prices"] {
  return async (_account, symbol, _start, _end, interval = "1d") =>
    bars(symbol, interval).map((bar) => ({ ...bar, symbol, interval, source: "fake" }));
}
