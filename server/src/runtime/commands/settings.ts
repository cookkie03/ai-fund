/** The commands that change settings and prompts, and back up the database. */
import { z } from "zod";
import { toIso } from "../../clock.ts";
import {
  previewSettings, restoreSettings, SettingsValidationError, updateSettings,
} from "../../config/settings-store.ts";
import { logger } from "../../log.ts";
import { computePromptDiff, loadPrompt, normalizeAgentName } from "../../prompts/loader.ts";
import { createDbBackup } from "../../storage/backup.ts";
import {
  insertBackupRecord, insertPromptVersion, latestPromptVersion, listPromptVersions,
} from "../../storage/office/versions.ts";
import {
  done, external, local, refused, text, type CommandContext, type CommandTable,
} from "./types.ts";

const log = logger("runtime.commands");

const reason = text(1, 1000);
const version = z.int().min(1);
const dryRun = z.boolean().default(false);
const confirm = z.boolean().default(false);

/** A refused settings change is an answer; anything else is a failure. */
function settingsRefusal(error: unknown) {
  if (!(error instanceof SettingsValidationError)) throw error;
  log.warning(`Settings refused: ${error.reasons.join("; ")}`);
  return refused(error.reasons);
}

/** Saves a settings change, then puts it at work. */
function save<D extends Record<string, unknown>>(context: CommandContext, change: () => D) {
  try {
    const result = change();
    context.db.afterCommit(() => context.applySettings());
    return done(result);
  } catch (error) {
    return settingsRefusal(error);
  }
}

const update = local(
  "UpdateSettings",
  z.strictObject({ changes: z.record(z.string(), z.unknown()), reason, confirm, dry_run: dryRun }),
  (context, input, { actor }) => {
    if (input.dry_run) {
      try {
        return done(previewSettings(context.db, input.changes));
      } catch (error) {
        return settingsRefusal(error);
      }
    }
    return save(context, () =>
      updateSettings(context.db, input.changes, { reason: input.reason, actor, confirm: input.confirm }));
  },
);

const restore = local(
  "RestoreSettings",
  z.strictObject({ version, reason, confirm }),
  (context, input, { actor }) =>
    save(context, () =>
      restoreSettings(context.db, input.version, { reason: input.reason, actor, confirm: input.confirm })),
);

/** The prompt an agent works with now, or an empty text when it has none. */
function currentPrompt(context: CommandContext, agent: string): string {
  try {
    return loadPrompt(agent, { latestVersion: (name) => latestPromptVersion(context.db, name) }).text;
  } catch (error) {
    log.warning(`Previous prompt of ${agent} unreadable, compared with an empty text`, error);
    return "";
  }
}

/** Stores a new version of a prompt and tells the cockpit. */
function savePrompt(
  context: CommandContext,
  prompt: { agent: string; actor: string; reason: string; storedReason: string; text: string },
) {
  const { agent, actor } = prompt;
  return context.db.transaction(() => {
    const [saved, chars] = insertPromptVersion(context.db, {
      agent, actor, reason: prompt.storedReason, text: prompt.text, ts: toIso(context.clock()),
    });
    context.events.append({
      type: "prompt.updated",
      subject: `prompt:${agent}:${saved}`,
      payload: { agent, version: saved, updated_by: actor, reason: prompt.reason },
      actor,
    });
    return done({ agent, version: saved, chars });
  });
}

const updatePrompt = local(
  "UpdatePrompt",
  z.strictObject({ agent: text(1), text: text(1, 100000), reason, dry_run: dryRun }),
  (context, input, { actor }) => {
    const agent = normalizeAgentName(input.agent);
    if (input.dry_run) {
      return done({ agent, diff: computePromptDiff(currentPrompt(context, agent), input.text), chars: [...input.text].length });
    }
    const why = input.reason.trim();
    if (!why) return refused("The reason is required");
    return savePrompt(context, { agent, actor, reason: why, storedReason: why, text: input.text });
  },
);

const restorePrompt = local(
  "RestorePrompt",
  z.strictObject({ agent: text(1), version, reason }),
  (context, input, { actor }) => {
    const agent = normalizeAgentName(input.agent);
    const why = input.reason.trim();
    if (!why) return refused("The reason is required");
    const target = listPromptVersions(context.db, agent, 200).find((row) => row.version === input.version);
    if (!target) return refused(`Prompt version ${input.version} not found for ${agent}`);
    const storedReason = `Restore v${input.version}: ${why}`;
    return savePrompt(context, { agent, actor, reason: why, storedReason, text: target.text });
  },
);

// VACUUM INTO cannot run inside a transaction, so the backup is not saved together with its record.
const backup = external("BackupDB", z.strictObject({}), async (context, _input, { actor }) => {
  const result = createDbBackup(context.db);
  context.db.transaction(() => {
    insertBackupRecord(context.db, { name: result.name, sizeBytes: result.size_bytes });
    context.events.append({ type: "health.changed", subject: "backup", payload: result, actor });
  });
  return done(result);
});

export const settingsCommands = {
  update_settings: update,
  restore_settings: restore,
  update_prompt: updatePrompt,
  restore_prompt: restorePrompt,
  backup_db: backup,
} satisfies CommandTable;
