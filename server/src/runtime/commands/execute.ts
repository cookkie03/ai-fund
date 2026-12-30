/** Runs a command once: checks its input, records the outcome as an event, answers a retry with it. */
import { errorText, logger } from "../../log.ts";
import type { AccountRuntime, CommandResult } from "../types.ts";
import { BRIDGE_COMMAND_NAMES, COMMANDS } from "./table.ts";
import { refused, type Command, type CommandContext, type CommandTable } from "./types.ts";

const log = logger("runtime.commands");

export const UNKNOWN_OUTCOME =
  "The outcome of this command is unknown: it was started and its result was never saved. " +
  "Check the orders and positions before sending it again with a new key";

type Attempt = { commandId: string | null; actor: string; command: Command; reason?: string | null };

/**
 * The `execute` of an account. `bridge` holds the Bridge commands, registered by their own package. It throws
 * `z.ZodError` for invalid input and answers with a `CommandResult` otherwise.
 */
export function createExecute(context: CommandContext, bridge: CommandTable = {}): AccountRuntime["execute"] {
  const extra = Object.keys(bridge).filter((name) => !BRIDGE_COMMAND_NAMES.includes(name));
  if (extra.length) throw new Error(`Not Bridge commands: ${extra.join(", ")}`);
  const commands: CommandTable = { ...COMMANDS, ...bridge };
  /** Commands being run now, so that a second call with the same key waits for the first. */
  const running = new Map<string, Promise<CommandResult>>();

  return async (name, payload, actor, commandId = null) => {
    const command = Object.hasOwn(commands, name) ? commands[name] : undefined;
    if (!command) return refused(`Command '${name}' is not available`);
    const input = command.schema.parse(payload) as never;
    const meta = { actor };

    // A preview changes nothing, so it leaves no record and can be asked again.
    if ((input as { dry_run?: boolean }).dry_run) return await command.run(context, input, meta);

    const { reason } = input as { reason?: string | null };
    const record = { commandId: commandId || null, actor, command, reason };
    if (!record.commandId) return run(context, record, input);
    const waiting = running.get(record.commandId);
    if (waiting) return waiting;
    const saved = savedResult(context, record.commandId);
    if (saved) return saved;
    const promise = run(context, record, input);
    running.set(record.commandId, promise);
    try {
      return await promise;
    } finally {
      running.delete(record.commandId);
    }
  };
}

/** The stored answer of a command already run, or started and never finished. */
function savedResult(context: CommandContext, commandId: string): CommandResult | null {
  const row = context.db.get<{ type: string; payload: string }>(
    "SELECT type, payload FROM events WHERE command_id = ? " +
      "AND type IN ('command.accepted', 'command.rejected', 'command.started') " +
      "ORDER BY type = 'command.started', id DESC LIMIT 1",
    commandId,
  );
  if (!row) return null;
  if (row.type === "command.started") return refused(UNKNOWN_OUTCOME);
  const { ok = false, data = {}, reasons = [] } = JSON.parse(row.payload);
  return { ok, data, reasons };
}

/** Writes the event that records one step of a command. */
function append(context: CommandContext, type: string, record: Attempt, payload: object): void {
  context.events.append({
    type,
    subject: `command:${record.command.event}`,
    payload: { command: record.command.event, ...(record.reason ? { reason: record.reason } : {}), ...payload },
    actor: record.actor,
    commandId: record.commandId,
  });
}

/** Records a command as accepted or rejected, and hands its result back. */
function recordResult(context: CommandContext, record: Attempt, result: CommandResult): CommandResult {
  const { ok, data, reasons } = result;
  append(context, ok ? "command.accepted" : "command.rejected", record, { ok, data, reasons });
  return result;
}

/** Runs one command and records how it ended; a failure becomes a refusal. */
async function run(context: CommandContext, record: Attempt, input: never): Promise<CommandResult> {
  const { command } = record;
  const meta = { actor: record.actor };
  try {
    if (!command.external) {
      // One transaction: a crash leaves neither the change nor its record.
      return context.db.transaction(() => recordResult(context, record, command.run(context, input, meta)));
    }
    // Saved before anything leaves: after a crash the key is known to be used.
    if (record.commandId) append(context, "command.started", record, {});
    const result = await command.run(context, input, meta);
    return context.db.transaction(() => recordResult(context, record, result));
  } catch (error) {
    log.error(`Command ${command.event} failed`, error);
    const failed = refused(errorText(error));
    try {
      return recordResult(context, record, failed);
    } catch (recordError) {
      log.error(`Saving the refusal of ${command.event} failed`, recordError);
      return failed;
    }
  }
}
