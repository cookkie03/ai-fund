/** When the jobs of the office run, and that a restart does not forget their last run. */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  expirePendingJob, marketAnalystJob, portfolioSyncJob, releaseQueuedJob, retentionJob,
} from "../../../src/runtime/jobs/office-jobs.ts";
import { dataRefreshJob } from "../../../src/runtime/jobs/data-refresh.ts";
import { recordRun } from "../../../src/runtime/jobs/job.ts";
import { insertOrder } from "../../../src/storage/office/orders.ts";
import { jobWorld } from "./world.ts";

const MONDAY = new Date("2026-06-01T14:30:00Z"); // 10:30 in New York

/** A time after another one, in milliseconds. */
const later = (from: Date, ms: number) => new Date(from.getTime() + ms);

test("the portfolio sync follows the market hours and writes only what changed", async () => {
  const world = jobWorld({ now: MONDAY });
  const job = portfolioSyncJob(world.context);
  assert.deepEqual(job.nextRun(MONDAY), MONDAY);
  await job.run(MONDAY);
  assert.deepEqual(job.nextRun(MONDAY), later(MONDAY, 15_000));
  await job.run(later(MONDAY, 15_000));
  assert.deepEqual(world.column("SELECT actor FROM events WHERE type = 'portfolio.synced'"), ["system:portfolio_sync"]);
  assert.equal(world.column("SELECT ts FROM portfolio_snapshots").length, 1);
  const saturday = new Date("2026-06-06T14:30:00Z");
  await job.run(saturday);
  assert.deepEqual(job.nextRun(saturday), later(saturday, 60_000));
});

test("the last runs survive a restart", () => {
  const { context } = jobWorld({ now: MONDAY });
  const day = 86_400_000;
  assert.deepEqual(retentionJob(context).nextRun(MONDAY), later(MONDAY, 7 * day));
  recordRun(context.events, "retention", MONDAY);
  recordRun(context.events, "data_refresh", MONDAY);
  assert.deepEqual(retentionJob(context).nextRun(later(MONDAY, 5 * day)), later(MONDAY, 7 * day));
  const next = dataRefreshJob(context).nextRun(later(MONDAY, 30_000))!;
  assert.ok(next >= later(MONDAY, 60_000) && next <= later(MONDAY, 3_600_000));
});

test("the Market Analyst is queued once per session", () => {
  const world = jobWorld({ now: MONDAY });
  const job = marketAnalystJob(world.context);
  job.run(MONDAY);
  job.run(MONDAY);
  assert.deepEqual(world.tasks("fixed_base").map((task) => task.when_ts.slice(0, 10)), ["2026-06-02"]);
  assert.equal(job.nextRun(MONDAY)!.toISOString().slice(0, 10), "2026-06-02");
});

/** Stores an order in the given state. */
function order(world: ReturnType<typeof jobWorld>, status: string, draft: object): void {
  insertOrder(world.db, {
    ticker: "AAPL", side: "buy", draft: { symbol: "AAPL", ...draft }, draftHash: status, approvalStatus: status === "pending" ? "pending" : "approved",
    clientOrderId: `${status}-${JSON.stringify(draft)}`, status,
  });
}

test("pending orders expire at their deadline, or at the end of the day", () => {
  const world = jobWorld({ now: MONDAY });
  const job = expirePendingJob(world.context);
  assert.equal(job.nextRun(MONDAY), null);
  order(world, "pending", {});
  assert.deepEqual(job.nextRun(MONDAY), new Date("2026-06-01T20:00:00Z"));
  assert.deepEqual(job.nextRun(new Date("2026-06-01T21:00:00Z")), new Date("2026-06-02T20:00:00Z"));
  order(world, "pending", { expires_at: "2026-06-01T16:00:00Z" });
  assert.deepEqual(job.nextRun(MONDAY), new Date("2026-06-01T16:00:00Z"));
});

test("queued orders are sent at once, then tried again every minute", () => {
  const world = jobWorld({ now: MONDAY });
  const job = releaseQueuedJob(world.context);
  assert.equal(job.nextRun(MONDAY), null);
  order(world, "queued", {});
  assert.deepEqual(job.nextRun(MONDAY), MONDAY);
  recordRun(world.events, "release_queued", MONDAY);
  assert.deepEqual(job.nextRun(MONDAY), later(MONDAY, 60_000));
});
