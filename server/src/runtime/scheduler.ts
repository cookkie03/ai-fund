/** The scheduler of an account: runs due tasks and jobs, then sleeps until the next one or until an event wakes it. */
import type { Clock } from "../clock.ts";
import { isHalted } from "../execution/system-halt.ts";
import { errorText, logger } from "../log.ts";
import { nextDueTs } from "../storage/office/cycles.ts";
import type { OfficeDb } from "../storage/office-db.ts";
import { parseWhen } from "../tools/context.ts";
import type { RuntimeEventLog } from "./events.ts";
import type { Job } from "./jobs/job.ts";

const log = logger("runtime.scheduler");

const WAKING_EVENTS = new Set([
  "task.enqueued", "task.failed", "task.moved", "order.created", "order.status_changed", "halt.changed", "cycle.closed",
]);
const RETRY_MS = 1000; // after a failure, or when something is due and cannot be delivered yet
const LONGEST_TIMER_MS = 2 ** 31 - 1; // a longer setTimeout would fire at once

export type Scheduler = ReturnType<typeof createScheduler>;

/** Builds the scheduler; `runDueTasks` delivers the due agent tasks and returns how many it started. */
export function createScheduler(parts: {
  db: OfficeDb;
  events: RuntimeEventLog;
  clock: Clock;
  jobs: Job[];
  runDueTasks: (now: Date) => Promise<number>;
}) {
  const { db, events, clock, jobs, runDueTasks } = parts;
  const nextRuns = new Map<string, Date | null>();
  let stopped = false;
  let woken = false;
  let endSleep: (() => void) | null = null;
  let loop: Promise<void> | null = null;
  /** Set by `start`: stops listening to the events. */
  let stopListening: () => void = () => {};

  /** Ends the current sleep, or skips the next one when the scheduler is busy. */
  function wake(): void {
    woken = true;
    endSleep?.();
  }

  /** Waits for a time, or without limit when it is null; `wake` ends it earlier. */
  async function sleep(ms: number | null): Promise<void> {
    if (!woken) {
      await new Promise<void>((resolve) => {
        const timer = ms === null ? null : setTimeout(resolve, Math.min(ms, LONGEST_TIMER_MS));
        endSleep = () => {
          if (timer) clearTimeout(timer);
          resolve();
        };
      });
    }
    endSleep = null;
    woken = false;
  }

  /** Runs one job; an error is recorded and stops this run only. */
  async function runJob(job: Job, now: Date): Promise<void> {
    let failure: string | null = null;
    try {
      await job.run(now);
    } catch (error) {
      log.error(`Job ${job.name} failed`, error);
      failure = errorText(error);
    }
    if (job.storesRuns) {
      events.append({ type: "job.finished", subject: `job:${job.name}`, payload: { error: failure }, actor: "scheduler" });
    }
  }

  /** The next run of a job; one that cannot tell is asked again later and does not stop the others. */
  function nextRunOf(job: Job, now: Date): Date | null {
    try {
      return job.nextRun(now);
    } catch (error) {
      log.error(`Next run of job ${job.name} not computable`, error);
      return new Date(now.getTime() + 60_000);
    }
  }

  /** Runs everything due now; returns how long to sleep in milliseconds, or null to wait for an event. */
  async function step(): Promise<number | null> {
    if (isHalted(db)) return null; // resuming wakes it
    const now = clock();
    const delivered = await runDueTasks(now);
    for (const job of jobs) {
      if (stopped || isHalted(db)) break;
      const next = nextRunOf(job, now);
      if (next && next <= now) await runJob(job, now);
    }

    const after = clock();
    const dues: number[] = [];
    const task = nextDueTs(db);
    const taskDue = task ? parseWhen(task) : null;
    if (task && !taskDue) log.warning(`Next due date unreadable: ${task}`);
    if (taskDue) dues.push(taskDue.date.getTime());
    for (const job of jobs) {
      const next = nextRunOf(job, after);
      nextRuns.set(job.name, next);
      if (next) dues.push(next.getTime());
    }
    if (dues.length === 0) return null;
    const wait = Math.min(...dues) - after.getTime();
    // Something overdue that could not start, for example for lack of a free slot: no busy loop.
    return wait > 0 ? wait : delivered > 0 ? 0 : RETRY_MS;
  }

  /** Repeats `step` and the sleep until `stop`. */
  async function run(): Promise<void> {
    while (!stopped) {
      let wait: number | null = RETRY_MS;
      try {
        wait = await step();
      } catch (error) {
        log.error("Error in the scheduler", error);
      }
      if (!stopped) await sleep(wait);
    }
  }

  return {
    step,
    wake,
    /** When each job runs next, as computed after the last pass. */
    nextRuns: () => nextRuns,
    /** Starts the loop; a second call does nothing. */
    start(): void {
      if (loop) return;
      stopListening = events.listen((event) => {
        if (WAKING_EVENTS.has(event.type)) wake();
      });
      loop = run();
    },
    /** Ends the loop and waits for the job at work. */
    async stop(): Promise<void> {
      stopped = true;
      stopListening();
      wake();
      await loop;
    },
  };
}
