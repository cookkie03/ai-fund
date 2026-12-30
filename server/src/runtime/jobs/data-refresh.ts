/** The job that extracts market data: it sleeps until something is due and fetches only that. */
import { earliestDue, refresh, SCHEDULED_KINDS } from "../../data/refresh.ts";
import { logger } from "../../log.ts";
import { lastRun, recordRun, type Job, type JobContext } from "./job.ts";

const log = logger("runtime.jobs");

const NAME = "data_refresh";
const SHORTEST_PAUSE_MS = 60_000;
const LONGEST_PAUSE_MS = 3_600_000; // a changed watchlist is picked up within this time

/** Refreshes the cache on the adaptive timetable, at least once an hour and at most once a minute. */
export function dataRefreshJob({ db, office, cache, events }: JobContext): Job {
  let due: Date | null = null;

  /** Works out when the next data is due; a failure leaves the hourly run. */
  function planNext(): void {
    try {
      due = earliestDue(cache);
    } catch (error) {
      log.error("The next extraction could not be computed", error);
      due = null;
    }
  }

  return {
    name: NAME,
    storesRuns: true,
    /** When the next data is due, within the shortest and the longest pause. */
    nextRun(now) {
      const last = lastRun(db, NAME);
      if (!last) return now;
      if (!due) planNext();
      const target = last.getTime() + LONGEST_PAUSE_MS;
      if (!due) return new Date(target);
      return new Date(Math.min(target, Math.max(due.getTime(), last.getTime() + SHORTEST_PAUSE_MS)));
    },
    /** Fetches what is due. */
    async run(now) {
      recordRun(events, NAME, now);
      try {
        await refresh(cache, { kinds: SCHEDULED_KINDS, adaptive: true, signal: office.stopping.signal });
      } finally {
        planNext();
      }
    },
  };
}
