/** The jobs of the office and its orders: portfolio sync, pending and queued orders, Market Analyst, cleanup. */
import { isMarketOpen } from "../../data/adaptive.ts";
import { parseDraftJson } from "../../execution/order-draft.ts";
import { expirePendingOrders, releaseQueuedOrders } from "../../execution/order-flow.ts";
import { logger } from "../../log.ts";
import { addTradingDays, dayOf, premarketAt } from "../../scheduling/tasks.ts";
import { parseWhen } from "../../tools/context.ts";
import { toolContextFor } from "../../workflows/context.ts";
import { checkDbSize, runRetention } from "../../workflows/maintenance.ts";
import { ensureFixedMarketAnalystActivations } from "../../workflows/market-analyst.ts";
import { syncPortfolio } from "../commands/portfolio-sync.ts";
import { lastRun, recordRun, type Job, type JobContext } from "./job.ts";

const log = logger("runtime.jobs");

const OPEN_SYNC_MS = 15_000;
const CLOSED_SYNC_MS = 60_000;
const RELEASE_RETRY_MS = 60_000;
const RETENTION_MS = 7 * 86_400_000;

/** Copies orders and portfolio from the broker: every 15 seconds with the market open, else every minute. */
export function portfolioSyncJob({ office, events }: JobContext): Job {
  let last: Date | null = null; // in memory: after a restart it runs at once
  return {
    name: "portfolio_sync",
    storesRuns: false,
    /** One interval after the last run, which is shorter while the market is open. */
    nextRun(now) {
      if (!last) return now;
      return new Date(last.getTime() + (isMarketOpen(now, office.settings.schedule) ? OPEN_SYNC_MS : CLOSED_SYNC_MS));
    },
    /** Copies orders and portfolio. */
    async run(now) {
      last = now;
      await syncPortfolio({ events }, office.flow, "system:portfolio_sync");
    },
  };
}

/** Removes old rows once a week, then checks the size of the database. */
export function retentionJob({ db, office, events }: JobContext): Job {
  const name = "retention";
  return {
    name,
    storesRuns: true,
    /** A week after the last run, or after the first start. */
    nextRun: (now) => new Date((lastRun(db, name) ?? now).getTime() + RETENTION_MS),
    /** Removes the old rows. */
    run(now) {
      recordRun(events, name, now);
      runRetention(office);
      checkDbSize(office);
    },
  };
}

/** Before every session makes sure that the Market Analyst has its pre-market activation in the queue. */
export function marketAnalystJob({ db, office, events }: JobContext): Job {
  const name = "market_analyst_fixed";
  return {
    name,
    storesRuns: true,
    /** At the next pre-market opening after the last run. */
    nextRun(now) {
      const { premarket_open: premarket } = office.settings.schedule;
      const last = lastRun(db, name);
      if (!last) return now;
      const today = premarketAt(dayOf(last), premarket);
      if (last < today && today.getUTCDay() % 6 !== 0) return today;
      return premarketAt(addTradingDays(dayOf(last), 1, toolContextFor(office).calendar), premarket);
    },
    /** Queues the next activation. */
    run(now) {
      recordRun(events, name, now);
      ensureFixedMarketAnalystActivations(office, now);
    },
  };
}

/** Rejects the orders nobody approved in time, at the first deadline written in their drafts. */
export function expirePendingJob({ db, office, events }: JobContext): Job {
  const name = "expire_pending";
  return {
    name,
    storesRuns: true,
    /** The first deadline of a pending order, else the end of the day; null when nothing is pending. */
    nextRun(now) {
      const rows = db.all<{ id: number; draft_json: string }>(
        "SELECT id, draft_json FROM orders WHERE approval_status = 'pending'",
      );
      if (rows.length === 0) return null;
      const deadlines = rows.flatMap((row) => {
        const text = parseDraftJson(row.draft_json).expires_at;
        const deadline = text ? parseWhen(String(text)) : null;
        if (text && !deadline) log.warning(`Unreadable deadline of order ${row.id}`);
        return deadline ? [deadline.date.getTime()] : [];
      });
      if (deadlines.length > 0) return new Date(Math.min(...deadlines));
      const close = new Date(now);
      close.setUTCHours(20, 0, 0, 0); // Issue #178
      return now < close ? close : new Date(close.getTime() + 86_400_000);
    },
    /** Rejects the expired orders. */
    async run(now) {
      recordRun(events, name, now);
      await expirePendingOrders(office.flow);
    },
  };
}

/**
 * Sends the queued orders. The broker keeps them until the market opens, so they leave at once; after a failure
 * they are tried again once a minute.
 */
export function releaseQueuedJob({ db, office, events }: JobContext): Job {
  const name = "release_queued";
  return {
    name,
    storesRuns: true,
    /** At once when an order is queued, then after the pause; null when none is. */
    nextRun(now) {
      if (!db.get("SELECT id FROM orders WHERE status = 'queued' LIMIT 1")) return null;
      const last = lastRun(db, name);
      return last ? new Date(last.getTime() + RELEASE_RETRY_MS) : now;
    },
    /** Sends the queued orders. */
    async run(now) {
      recordRun(events, name, now);
      await releaseQueuedOrders(office.flow);
    },
  };
}
