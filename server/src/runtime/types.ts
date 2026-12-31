/** What the parts of a running account share: the reads, the HTTP API, the jobs and the commands. */
import type { Broker } from "../brokers/types.ts";
import type { Clock } from "../clock.ts";
import type { Env } from "../config/env.ts";
import type { OfficeSettings } from "../config/office-settings.ts";
import type { OfficeDb } from "../storage/office-db.ts";
import type { MarketData } from "../tools/market-data.ts";
import type { RuntimeEventLog } from "./events.ts";

/** The state of a running account that is not in the database. */
export type RuntimeStatus = {
  brokerConfigured: boolean;
  streamConnected: boolean;
  streamError: string | null;
  /** Next run of each job as ISO text, null when it has none. */
  nextRuns: Record<string, string | null>;
};

/** What a read may use. A read never writes. */
export type ReadContext = {
  db: OfficeDb;
  clock: Clock;
  /** The account's variables and keys: a read never returns a value from here. */
  env: Env;
  /** The settings the account started with: compared with the saved ones, they tell what waits for a restart. */
  settingsAtStart: OfficeSettings;
  /** Null when the account has no broker keys. */
  broker: Broker | null;
  marketData: MarketData;
  status(): RuntimeStatus;
};

export type CommandResult = { ok: boolean; data: Record<string, unknown>; reasons: string[] };

/** One account at work. */
export type AccountRuntime = ReadContext & {
  accountLabel: string;
  events: RuntimeEventLog;
  /** Checks and runs a command by its API name; the same `commandId` never runs twice. */
  execute(name: string, payload: unknown, actor: string, commandId?: string | null): Promise<CommandResult>;
  /** Writes the text of the briefing since a time, when it is missing. */
  ensureBriefingSummary(since: string): Promise<void>;
  start(): Promise<void>;
  stop(): Promise<void>;
};
