/** The scheduler: what runs, how long it sleeps, what wakes it and how it stops. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { haltSystem, resumeSystem } from "../../src/execution/system-halt.ts";
import type { Job } from "../../src/runtime/jobs/job.ts";
import { createScheduler } from "../../src/runtime/scheduler.ts";
import { enqueueScheduledTask } from "../../src/storage/office/cycles.ts";
import { createTestOffice, NOW } from "../workflows/office-desk.ts";

/** A date some seconds after the start of the test. */
const after = (seconds: number) => new Date(NOW.getTime() + seconds * 1000);

/** A scheduler with these jobs; `runDueTasks` counts its calls and starts `delivers` tasks. */
function setup(jobs: Partial<Job>[] = [], delivers = 0) {
  const desk = createTestOffice();
  const passes = { count: 0 };
  const scheduler = createScheduler({
    db: desk.db, events: desk.events, clock: () => desk.time.now,
    jobs: jobs.map((job, i) => ({ name: `job${i}`, storesRuns: true, nextRun: () => null, run: () => {}, ...job })),
    runDueTasks: async () => {
      passes.count += 1;
      return delivers;
    },
  });
  /** Queues a task due after some seconds. */
  const queue = (seconds: number) => enqueueScheduledTask(desk.db, {
    agent: "market_analyst", chat: "Macro", whenTs: after(seconds).toISOString(), source: "manual", reason: "x",
  });
  return { ...desk, scheduler, passes, queue };
}

/** Lets the pending promises finish. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

test("sleeps until the earliest task or job, and without limit when there is none", async () => {
  assert.equal(await setup().scheduler.step(), null);
  const { scheduler, queue } = setup([{ nextRun: () => after(90) }]);
  assert.equal(await scheduler.step(), 90_000);
  queue(30);
  assert.equal(await scheduler.step(), 30_000);
  assert.deepEqual([...scheduler.nextRuns()], [["job0", after(90)]]);
});

test("a due task that could not start is tried again after a second, not in a busy loop", async () => {
  const waiting = setup();
  waiting.queue(-60);
  assert.equal(await waiting.scheduler.step(), 1000);
  const moving = setup([], 1);
  moving.queue(-60);
  assert.equal(await moving.scheduler.step(), 0);
});

test("a failed job is recorded and the others still run", async () => {
  const ran: string[] = [];
  let due = NOW;
  const { scheduler, db } = setup([
    { nextRun: () => due, run: () => { throw new Error("vendor down"); } },
    { nextRun: () => due, run: () => { ran.push("second"); due = after(60); } },
    { nextRun: () => { throw new Error("unreadable"); } },
    { nextRun: () => due, storesRuns: false },
  ]);
  assert.equal(await scheduler.step(), 60_000);
  assert.deepEqual(ran, ["second"]);
  assert.deepEqual(
    db.all("SELECT subject, payload FROM events WHERE type = 'job.finished'").map((row) => [row.subject, JSON.parse(row.payload)]),
    [["job:job0", { error: "vendor down" }], ["job:job1", { error: null }]],
  );
});

test("a halt stops everything until the trading resumes", async () => {
  const { scheduler, db, passes } = setup();
  await haltSystem(db);
  assert.equal(await scheduler.step(), null);
  assert.equal(passes.count, 0);
  scheduler.start();
  await settle();
  resumeSystem(db);
  await settle();
  assert.equal(passes.count, 1);
  await scheduler.stop();
});

test("a new task wakes the loop, other events do not, and stop ends it", async () => {
  const { scheduler, events, passes, queue } = setup();
  scheduler.start();
  scheduler.start(); // changes nothing
  await settle();
  assert.equal(passes.count, 1);
  events.append({ type: "inbox.changed", subject: "x", payload: {}, actor: "test" });
  await settle();
  assert.equal(passes.count, 1);
  queue(3600);
  events.append({ type: "task.enqueued", subject: "task:1", payload: {}, actor: "test" });
  await settle();
  assert.equal(passes.count, 2);
  await scheduler.stop();
  events.append({ type: "task.enqueued", subject: "task:2", payload: {}, actor: "test" });
  await settle();
  assert.equal(passes.count, 2);
});
