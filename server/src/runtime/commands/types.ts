/** What a command is made of, and everything its handler may use. */
import { z } from "zod";
import type { Clock } from "../../clock.ts";
import type { Env } from "../../config/env.ts";
import type { OfficeSettings } from "../../config/office-settings.ts";
import type { OfficeDb } from "../../storage/office-db.ts";
import type { MarketData } from "../../tools/market-data.ts";
import type { Office } from "../../workflows/context.ts";
import type { RuntimeEventLog } from "../events.ts";
import type { CommandResult } from "../types.ts";

/** What the handlers use. The runtime core builds one per account. */
export type CommandContext = {
  db: OfficeDb;
  events: RuntimeEventLog;
  clock: Clock;
  env: Env;
  /** The settings the account runs with now. */
  settings(): OfficeSettings;
  marketData: MarketData;
  /** The Agent Office with its order flow. Null without broker keys: the commands about orders are then refused. */
  office: Office | null;
  /** Puts the settings just saved at work: the "live" ones apply now, and the scheduler wakes for them. */
  applySettings(): void;
  /** Reads the data of the watched tickers again; `null` when there is nothing to refresh. */
  refreshData(force: boolean, kinds: string[] | null): Promise<object | null>;
  /** Fetches the news sources now. */
  refreshNews(): Promise<void>;
};

export type Meta = { actor: string };

/**
 * A command of the table. `event` names it in the stored events. A local command only touches the database and is
 * saved together with its record; an external one reaches outside and cannot be. The cockpit reads its payload
 * type from `z.input` of `schema` and its result from what `run` returns, so both stay as precise as written.
 */
export type Command = { event: string; schema: z.ZodType } & (
  | { external: false; run: (context: CommandContext, input: never, meta: Meta) => CommandResult }
  | { external: true; run: (context: CommandContext, input: never, meta: Meta) => Promise<CommandResult> }
);

/** Commands by API name; check a table with `satisfies`, so that each entry keeps its own types. */
export type CommandTable = Record<string, Command>;

/** A command whose effects are all in the database. */
export function local<S extends z.ZodType, R extends CommandResult>(
  event: string, schema: S, run: (context: CommandContext, input: z.output<S>, meta: Meta) => R,
) {
  return { event, schema, external: false as const, run };
}

/** A command that calls a broker, a vendor or another store. */
export function external<S extends z.ZodType, R extends CommandResult>(
  event: string, schema: S, run: (context: CommandContext, input: z.output<S>, meta: Meta) => Promise<R>,
) {
  return { event, schema, external: true as const, run };
}

/** A successful answer. */
export function done<D extends Record<string, unknown>>(data: D) {
  return { ok: true as const, data, reasons: [] as string[] };
}

/** A refusal with its reasons; `data` says what it was about, when there is something to say. */
export function refused<D extends Record<string, unknown> = Record<never, never>>(
  reasons: string | string[], data?: D,
) {
  return { ok: false as const, data: data ?? ({} as D), reasons: typeof reasons === "string" ? [reasons] : reasons };
}

export const NO_BROKER = "No broker is configured for this account";

/** Text with a length counted in characters, not in UTF-16 units. */
export function text(min = 0, max = Number.POSITIVE_INFINITY) {
  return z.string().refine(
    (value) => {
      const length = [...value].length;
      return length >= min && length <= max;
    },
    { message: `Text must have between ${min} and ${max} characters` },
  );
}

export const id = z.int().positive();
