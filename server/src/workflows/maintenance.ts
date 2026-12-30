/** Housekeeping: database size alerts, retention and the recovery of cycles left open. */
import { toIso } from "../clock.ts";
import { logger } from "../log.ts";
import { setAgentStatus } from "../storage/office/agents.ts";
import {
  agentsWorkingOnCycle, closeCycle, enqueueScheduledTask, getCycle, listOpenCycles, workingAgentNames,
} from "../storage/office/cycles.ts";
import { checkDbSizeAlert } from "../storage/office/versions.ts";
import { runRetentionJob, type RetentionStats } from "../storage/retention.ts";
import { nowText, type Office } from "./context.ts";

const log = logger("workflows.maintenance");

/** Raises an Inbox alert when the database is larger than `db_size_alert_mb`. */
export function checkDbSize(office: Office): boolean {
  return checkDbSizeAlert(office.db, office.settings.db_size_alert_mb, nowText(office));
}

/** Applies the retention policies and gives free space back. */
export function runRetention(office: Office, today: Date = office.flow.clock()): RetentionStats {
  const retention = office.settings.retention;
  return runRetentionJob(office.db, {
    today,
    policy: {
      dailyYears: Math.floor(retention.daily_prices_days / 365),
      weeklyYears: Math.floor(retention.weekly_prices_days / 365),
      hourlyDays: retention.hourly_bars_days,
      newsFullTextDays: retention.full_news_days,
      llmContentDays: retention.llm_logs_days,
    },
  });
}

/** Closes a cycle that no run of this process will finish; a failure is logged. */
export function closeInterruptedCycle(office: Office, cycleId: number, ticker: string): void {
  const { db } = office;
  try {
    if (getCycle(db, cycleId)?.status !== "open") return;
    closeCycle(db, { cycleId, outcome: "interrupted", closedTs: nowText(office) });
    db.eventLog?.append({
      type: "cycle.closed",
      subject: `cycle:${cycleId}`,
      payload: { cycle_id: cycleId, ticker, outcome: "interrupted" },
      actor: "cycle",
    });
  } catch (error) {
    log.error(`Failed to close cycle ${cycleId}`, error);
  }
}

/** Marks the agent as idle; a failure is only logged. */
function setIdle(office: Office, agent: string): void {
  try {
    setAgentStatus(office.db, { agent, status: "idle", ts: nowText(office) });
  } catch (error) {
    log.error(`Failed to idle agent ${agent}`, error);
  }
}

/**
 * Called before the scheduler starts: closes every open cycle no run owns, and queues a task that resumes its
 * analysis. Returns the ids of those tasks.
 */
export function reconcileOpenCycles(office: Office, now: Date = office.flow.clock()): number[] {
  const { db } = office;
  const recovery: number[] = [];
  for (const { id, ticker } of listOpenCycles(db)) {
    if (office.liveCycles.has(id)) continue;
    closeInterruptedCycle(office, id, ticker);
    // Agents left "working" by the dead cycle go back to idle.
    for (const agent of agentsWorkingOnCycle(db, id)) setIdle(office, agent);
    recovery.push(enqueueScheduledTask(db, {
      agent: "portfolio_manager",
      chat: ticker,
      whenTs: toIso(now),
      source: "recovery",
      reason: `Recovery: cycle #${id} was interrupted on restart and needs to resume`,
      data: { ticker, recovery_of_cycle: id, source: "recovery" },
    }));
  }
  // At startup no cycle is live: clear any working status not tied to a cycle.
  if (office.liveCycles.size === 0) for (const agent of workingAgentNames(db)) setIdle(office, agent);
  return recovery;
}

/**
 * At startup, settles the proposals whose order was being sent when the process stopped: accepted when their
 * order exists, deferred otherwise, so that none looks at work for ever.
 */
export function settleInterruptedProposals(office: Office): void {
  office.db.run(
    "UPDATE proposals SET status = CASE WHEN EXISTS (SELECT 1 FROM orders WHERE orders.proposal_id = proposals.id " +
      "AND orders.status NOT IN ('rejected', 'cancelled', 'expired', 'superseded')) THEN 'accepted' ELSE 'deferred' END WHERE status = 'processing'",
  );
}
