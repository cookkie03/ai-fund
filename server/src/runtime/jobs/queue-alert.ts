/** How the alert jobs put a task in the queue. */
import type { TaskSource } from "../../scheduling/tasks.ts";
import { enqueueScheduledTask } from "../../storage/office/cycles.ts";
import type { JobContext } from "./job.ts";

export type Alert = {
  agent: "portfolio_manager" | "market_analyst";
  chat: string;
  whenTs: string;
  source: TaskSource;
  reason: string;
  data: Record<string, unknown>;
};

/** Adds the alert to the task queue and records it in the event log: both, or neither. */
export function queueAlert(context: JobContext, alert: Alert): void {
  const { source, reason, data } = alert;
  context.db.transaction(() => {
    const taskId = enqueueScheduledTask(context.db, alert);
    context.events.append({
      type: "task.enqueued",
      subject: `task:${taskId}`,
      payload: { task_id: taskId, ...(data.ticker ? { ticker: data.ticker } : {}), source, reason },
      actor: "scheduler",
    });
  });
}
