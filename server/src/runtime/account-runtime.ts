/** One account at work: joins its database, broker, data, agents, jobs and commands, and starts and stops them. */
import { createAgentRuntimes } from "../agents/runtimes.ts";
import type { AgentHarness } from "../agents/types.ts";
import { createBridge } from "../bridge/bridge.ts";
import { alpacaBroker, alpacaCredentials } from "../brokers/alpaca.ts";
import { alpacaTradeUpdateStream, type StreamOptions, type TradeUpdateStream } from "../brokers/alpaca-stream.ts";
import type { Broker } from "../brokers/types.ts";
import { systemClock, toIso, type Clock } from "../clock.ts";
import { ACCOUNT_LABEL, DB, type Env } from "../config/env.ts";
import type { OfficeSettings } from "../config/office-settings.ts";
import { activeSettings } from "../config/settings-store.ts";
import { createDataCache, type Feeds } from "../data/cache.ts";
import { createMarketData, dataAccount } from "../data/market-data.ts";
import { refresh } from "../data/refresh.ts";
import { applyUpdate, createOrderFlow } from "../execution/order-flow.ts";
import { createTradeManager } from "../execution/trade-manager.ts";
import { logger } from "../log.ts";
import { registerAgent } from "../storage/office/agents.ts";
import { getFlag, listWatchlist, setFlag } from "../storage/office/tickers.ts";
import { lockDatabase } from "../storage/database.ts";
import { openOfficeDb, type OfficeDb } from "../storage/office-db.ts";
import { RegistryWriter } from "../storage/registry.ts";
import { addToWatchlist } from "../tools/watchlist.ts";
import { buildAgentSpec } from "../workflows/agent-specs.ts";
import { createOffice, settled, type Office } from "../workflows/context.ts";
import { reconcileOpenCycles, settleInterruptedProposals } from "../workflows/maintenance.ts";
import { runOnce, stop as stopOffice } from "../workflows/office.ts";
import { queueMissingTradeReviews } from "../workflows/trade-review.ts";
import { createExecute } from "./commands/execute.ts";
import { syncPortfolio } from "./commands/portfolio-sync.ts";
import type { CommandContext } from "./commands/types.ts";
import { createEventLog, type RuntimeEventLog } from "./events.ts";
import { earningsAlertJob, macroAlertJob } from "./jobs/calendar-alerts.ts";
import { dataRefreshJob } from "./jobs/data-refresh.ts";
import type { JobContext } from "./jobs/job.ts";
import { marketShockJob } from "./jobs/market-shock.ts";
import { newsJob, refreshNews } from "./jobs/news.ts";
import {
  expirePendingJob, marketAnalystJob, portfolioSyncJob, releaseQueuedJob, retentionJob,
} from "./jobs/office-jobs.ts";
import { priceAlertJob } from "./jobs/price-alerts.ts";
import { runningSettings } from "./reads/settings.ts";
import { createScheduler } from "./scheduler.ts";
import type { AccountRuntime, ReadContext } from "./types.ts";

const log = logger("runtime.account");

/** What an account is built from. The parts after `env` are replaced in tests and in the demo. */
export type AccountParts = {
  /** The account's variables: its keys, its database path (`AI_FUND_DB`) and its name. */
  env: Env;
  broker?: Broker;
  harness?: AgentHarness;
  clock?: Clock;
  feeds?: Partial<Feeds>;
  /** Opens the broker's stream of trade updates; null for none. */
  openStream?: ((handlers: Pick<StreamOptions, "onTradeUpdate" | "onReconnect">) => TradeUpdateStream) | null;
};

/** Connects to the account's broker; throws when a key or the address is missing. */
function connectBroker(env: Env): Broker {
  const credentials = alpacaCredentials(env);
  if (!credentials.apiKey || !credentials.secretKey) throw new Error("The broker keys are missing");
  if (!credentials.tradingUrl) throw new Error("The broker address is missing");
  return alpacaBroker(credentials);
}

/** The programs that run the agents, with the limits of the settings; every run ends in the event log. */
function connectAgents(env: Env, settings: OfficeSettings, events: RuntimeEventLog): AgentHarness {
  return createAgentRuntimes({
    env,
    replyTimeoutMs: settings.llm.reply_timeout_s * 1000,
    requestTimeoutMs: settings.llm.request_timeout_s * 1000,
    maxRetries: settings.llm.max_retries,
    onRun: (run) =>
      events.append({ type: "agent.run_finished", subject: `run:${run.run_id}`, payload: run, actor: run.agent }),
  });
}

/** Writes the configured agents in the database, where the cockpit lists them. */
function registerAgents(db: OfficeDb, settings: OfficeSettings, env: Env): void {
  for (const name of Object.keys(settings.agents)) {
    const { model, endpoint, effort, promptHash } = buildAgentSpec(name, settings, env, db);
    registerAgent(db, { name, role: name, config: { model, endpoint, effort }, promptHash });
  }
}

/** Fills the watchlist of a new account once; a list the user emptied later stays empty. */
function seedWatchlist(office: Office): void {
  const { db, settings } = office;
  const ts = toIso(office.flow.clock());
  if (getFlag(db, "watchlist.seeded")) return;
  db.transaction(() => {
    if (listWatchlist(db).length === 0) {
      for (const ticker of settings.starter_watchlist) {
        addToWatchlist(db, { ticker, reason: "Starter watchlist", actor: "system:seed", addedTs: ts });
      }
    }
    setFlag(db, { key: "watchlist.seeded", value: "1", ts });
  });
}

/** Builds an account; nothing runs before `start`. Whoever called it closes `db`, after `stop`. */
export function createAccountRuntime(parts: AccountParts): AccountRuntime {
  const { env, clock = systemClock } = parts;
  const broker = parts.broker ?? connectBroker(env);
  const db = openOfficeDb(env[DB] || ":memory:");
  try {
    return assemble(parts, env, clock, broker, db);
  } catch (error) {
    db.close();
    throw error;
  }
}

/** Joins the parts of an account around its open database. */
function assemble(parts: AccountParts, env: Env, clock: Clock, broker: Broker, db: OfficeDb): AccountRuntime {
  const settingsAtStart = activeSettings(db);
  const events = createEventLog(db, clock);
  db.eventLog = events;

  const cache = createDataCache({
    db, clock, feeds: parts.feeds, settings: () => office.settings, account: () => dataAccount(office.settings, env),
  });
  const marketData = createMarketData(cache);
  const flow = createOrderFlow({
    db, broker, clock, trades: createTradeManager(db, broker, clock), approvalMode: settingsAtStart.approval_mode,
  });
  const registry = new RegistryWriter(db);
  const harness = parts.harness ?? connectAgents(env, settingsAtStart, events);
  const office = createOffice({ flow, harness, marketData, settings: settingsAtStart, registry, env });

  const jobContext: JobContext = { db, office, cache, events };
  const scheduler = createScheduler({
    db, events, clock,
    runDueTasks: async (now) => (await runOnce(office, now)).length,
    jobs: [
      dataRefreshJob, portfolioSyncJob, retentionJob, marketAnalystJob, expirePendingJob, releaseQueuedJob,
      priceAlertJob, marketShockJob, earningsAlertJob, macroAlertJob, newsJob,
    ].map((create) => create(jobContext)),
  });

  /** Aligns orders and portfolio with the broker; a failure is logged, and the sync job tries again. */
  async function reconcile(actor: string): Promise<void> {
    try {
      await syncPortfolio({ events }, flow, actor);
    } catch (error) {
      log.error("Broker reconciliation failed", error);
    }
  }

  const handlers = {
    /** Applies an update of the broker, then shows it in the portfolio at once. */
    onTradeUpdate: async (update: Parameters<typeof applyUpdate>[1]) => {
      try {
        await applyUpdate(flow, update);
      } catch (error) {
        log.error("Error applying a broker update: the sync reads the order again", error);
      }
      await reconcile("system:broker_trade_update");
    },
    /** Reads what happened while the stream was down. */
    onReconnect: () => reconcile("system:broker_reconnect"),
  };
  /** Opens the stream of the account's own broker. */
  const openStream = () => alpacaTradeUpdateStream({ ...alpacaCredentials(env), ...handlers });
  const stream = parts.openStream === undefined ? openStream() : (parts.openStream?.(handlers) ?? null);

  const context: ReadContext = {
    db, clock, env, settingsAtStart, broker, marketData,
    /** The state of the account that only the process knows. */
    status: () => ({
      brokerConfigured: true,
      streamConnected: stream?.connected ?? false,
      streamError: stream?.lastError ?? null,
      nextRuns: Object.fromEntries([...scheduler.nextRuns()].map(([name, next]) => [name, next && toIso(next)])),
    }),
  };

  const commandContext: CommandContext = {
    db, events, clock, env, marketData, office,
    /** The settings at work now. */
    settings: () => office.settings,
    /** Uses the saved settings that apply without a restart. */
    applySettings() {
      office.settings = runningSettings(context);
      scheduler.wake();
    },
    /** Reads the data of the followed tickers again. */
    refreshData: (force, kinds) => refresh(cache, { force, kinds, signal: office.stopping.signal }),
    /** Fetches the news now. */
    refreshNews: () => refreshNews(jobContext),
  };
  const bridge = createBridge({
    ...context, events, harness,
    /** The settings at work now. */
    settings: () => office.settings,
    /** Runs a command the user confirmed in a conversation. */
    execute: (...call) => execute(...call),
  });
  const execute = createExecute(commandContext, bridge.commands);

  let unlock: (() => void) | null = null;

  return {
    ...context,
    accountLabel: env[ACCOUNT_LABEL] || "default",
    events,
    execute,
    ensureBriefingSummary: bridge.ensureBriefingSummary,

    /** Takes the database for this process, repairs what a crash left open and starts working. */
    async start() {
      unlock = lockDatabase(env[DB] || ":memory:");
      registerAgents(db, settingsAtStart, env);
      seedWatchlist(office);
      const recovered = reconcileOpenCycles(office);
      if (recovered.length > 0) log.info(`${recovered.length} cycles interrupted by the last stop will resume`);
      settleInterruptedProposals(office);
      queueMissingTradeReviews(office);
      await reconcile("system:startup");
      bridge.start();
      stream?.start();
      events.append({ type: "runtime.started", subject: "runtime", payload: { db_path: env[DB] ?? "" }, actor: "runtime" });
      scheduler.start();
    },

    /** Interrupts the agents, waits for the orders being sent and releases the database; also after a failed start. */
    async stop() {
      const scheduled = scheduler.stop(); // first, so that nothing new starts
      stopOffice(office);
      await Promise.all([scheduled, stream?.stop(), bridge.stop()]);
      await settled(office);
      await flow.lock.run(async () => {});
      registry.close();
      if (!unlock) return;
      events.append({ type: "runtime.stopped", subject: "runtime", payload: {}, actor: "runtime" });
      unlock();
      unlock = null;
    },
  };
}
