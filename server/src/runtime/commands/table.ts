/**
 * Every command the Runtime knows, by API name. The cockpit imports these types only:
 * `z.input<Commands[N]["schema"]>` is a payload, `Awaited<ReturnType<Commands[N]["run"]>>` its result.
 */
import { newsCommands } from "./news.ts";
import { officeCommands } from "./office.ts";
import { orderCommands } from "./orders.ts";
import { proposalCommands } from "./proposals.ts";
import { settingsCommands } from "./settings.ts";
import type { CommandTable } from "./types.ts";

// What the Bridge package writes its own entries with.
export {
  done, external, local, refused, type Command, type CommandContext, type CommandTable, type Meta,
} from "./types.ts";

export const COMMANDS = {
  ...officeCommands,
  ...orderCommands,
  ...proposalCommands,
  ...settingsCommands,
  ...newsCommands,
} satisfies CommandTable;

export type Commands = typeof COMMANDS;

/** Implemented by the Bridge package, which hands them to `createExecute`. */
export const BRIDGE_COMMAND_NAMES: readonly string[] = [
  "bridge_say", "bridge_rename_conversation", "bridge_archive_conversation", "bridge_stop",
  "bridge_action_decide", "mark_briefing_seen",
];
