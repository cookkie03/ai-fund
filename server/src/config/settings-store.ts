/** Versioned office settings: the defaults plus the changes saved from the cockpit, kept in the DB. */
import { isDeepStrictEqual } from "node:util";
import { logger } from "../log.ts";
import type { OfficeDb } from "../storage/office-db.ts";
import {
  insertSettingsVersion, latestSettingsVersion, listSettingsVersions,
} from "../storage/office/versions.ts";
import { type OfficeSettings, officeSettingsSchema } from "./office-settings.ts";
import { type SettingSpec, settingsSchema } from "./settings-schema.ts";

const log = logger("config.settings-store");

type Values = Record<string, unknown>;
export type SettingChange = {
  key: string;
  old: unknown;
  new: unknown;
  apply: SettingSpec["apply"];
  ok: true;
  reason: null;
};
/** Who saves and why; `confirm` is the explicit consent that a setting touching capital needs. */
export type Save = { reason: string; actor: string; confirm?: boolean };

/** A settings change that cannot be saved; `reasons` lists every problem found. */
export class SettingsValidationError extends Error {
  reasons: string[];

  constructor(reasons: string[]) {
    super(reasons.join("; "));
    this.name = "SettingsValidationError";
    this.reasons = reasons;
  }
}

/** True for a plain object, not null and not a list. */
const isObject = (value: unknown): value is Values =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The value at a dotted path: `getNested({ a: { b: 1 } }, "a.b")` is 1; null when there is none. */
export function getNested(object: unknown, path: string): unknown {
  let current = object;
  for (const part of path.split(".")) {
    if (!isObject(current) || !Object.hasOwn(current, part)) return null;
    current = current[part];
  }
  return current;
}

/** Writes a value at a dotted path, creating the missing objects on the way. */
function setNested(object: Values, path: string, value: unknown): void {
  const parts = path.split(".");
  let current = object;
  for (const part of parts.slice(0, -1)) {
    if (!Object.hasOwn(current, part) || !isObject(current[part])) current[part] = {};
    current = current[part] as Values;
  }
  current[parts.at(-1)!] = value;
}

/** A copy of the settings with the saved overrides applied. */
function withOverrides(base: OfficeSettings, overrides: Values): Values {
  const values: Values = structuredClone(base);
  for (const [key, value] of Object.entries(overrides)) {
    // Rows saved before the cockpit name was mapped to the stored one.
    setNested(values, key.replace(/^(agents\..+\.daily_budget)_usd$/, "$1"), value);
  }
  return values;
}

/** Defaults with the saved changes on top, as a nested object. */
export function activeSettingsDict(db: OfficeDb, base = officeSettingsSchema.parse({})): Values {
  const row = latestSettingsVersion(db);
  if (!row) return structuredClone(base);
  try {
    return withOverrides(base, JSON.parse(row.after_json));
  } catch (error) {
    log.error("Saved settings unreadable: using the defaults, and every order waits for an approval", error);
    // Whether the user asked to approve orders is unknown: never send one on a guess.
    return { ...structuredClone(base), approval_mode: "manual" };
  }
}

/** The settings in force, as the typed object the rest of the code uses. */
export function activeSettings(db: OfficeDb, base?: OfficeSettings): OfficeSettings {
  return officeSettingsSchema.parse(activeSettingsDict(db, base));
}

/** The value as text for an error message. */
const shown = (value: unknown) => (typeof value === "string" ? `'${value}'` : JSON.stringify(value));
/** True for null or an empty string. */
const blank = (value: unknown) => value === null || (typeof value === "string" && !value.trim());

/** The value as a number allowed by the setting; throws when unreadable or out of range. */
function checkNumber(spec: SettingSpec, raw: unknown): number {
  const whole = spec.type === "int";
  const readable = typeof raw === "number" || typeof raw === "boolean" ||
    (typeof raw === "string" && (whole ? /^\s*[+-]?\d+\s*$/.test(raw) : raw.trim() !== ""));
  const value = readable ? (whole ? Math.trunc(Number(raw)) : Number(raw)) : Number.NaN;
  if (!Number.isFinite(value)) throw new Error(`must be ${whole ? "an integer" : "a number"} (${shown(raw)})`);
  if (spec.min !== undefined && value < spec.min) throw new Error(`${value} below the minimum (${spec.min})`);
  if (spec.max !== undefined && value > spec.max) throw new Error(`${value} above the maximum (${spec.max})`);
  return value;
}

/** The ticker in upper case; throws when it is not a non-empty text. */
const tickerName = (raw: unknown): string => {
  if (typeof raw !== "string" || !raw.trim()) throw new Error(`not a ticker (${shown(raw)})`);
  return raw.trim().toUpperCase();
};

/** The value ready to be saved, or an error that says what is wrong with it. */
function checkValue(spec: SettingSpec, raw: unknown): unknown {
  if (spec.type === "int" || spec.type === "float") {
    return spec.optional && blank(raw) ? null : checkNumber(spec, raw);
  }
  if (spec.type === "enum") {
    if (typeof raw !== "string" || !spec.options!.includes(raw)) {
      const allowed = spec.options!.map((option) => `'${option}'`).join(", ");
      throw new Error(`invalid value ${shown(raw)}, allowed [${allowed}]`);
    }
    return raw;
  }
  if (spec.type === "list") {
    if (!Array.isArray(raw)) throw new Error("must be a list");
    return [...new Set(raw.map(tickerName))];
  }
  if (spec.type === "map") {
    if (!isObject(raw)) throw new Error("must be a list of ticker and value pairs");
    const number = { ...spec, type: "float" as const };
    return Object.fromEntries(Object.entries(raw).map(([key, value]) => [tickerName(key), checkNumber(number, value)]));
  }
  if (typeof raw !== "string" || (!raw.trim() && !spec.optional)) throw new Error("invalid string");
  const value = raw.trim();
  if (spec.type === "time" && !/^([01]?\d|2[0-3]):[0-5]?\d$/.test(value)) {
    throw new Error(`must be a time like 09:30 (${shown(raw)})`);
  }
  return value;
}

/** The key under which a setting is stored: the cockpit says `daily_budget_usd`, storage says `daily_budget`. */
const storedKey = (key: string) => key.replace(/^(agents\..+\.daily_budget)_usd$/, "$1");

/**
 * Checks a change (only the settings being changed) and returns it with clean values under their stored keys:
 * `{ max_parallel: "4" }` gives `{ max_parallel: 4 }`. One wrong value refuses all, and every one is listed.
 */
export function validatePartial(partial: Values, settings = officeSettingsSchema.parse({})): Values {
  const schema = settingsSchema(settings);
  if (Object.keys(partial).length === 0) throw new SettingsValidationError(["No setting to modify"]);
  const reasons: string[] = [];
  const clean: Values = {};
  for (const [key, raw] of Object.entries(partial)) {
    if (!Object.hasOwn(schema, key)) {
      reasons.push(`${key.startsWith("agents.") ? "Invalid agent setting" : "Unknown setting"}: ${key}`);
      continue;
    }
    try {
      clean[storedKey(key)] = checkValue(schema[key]!, raw);
    } catch (error) {
      reasons.push(`${key}: ${(error as Error).message}`);
    }
  }
  if (reasons.length) throw new SettingsValidationError(reasons);
  return clean;
}

// A switch is true in the defaults and 1 when saved: they are the same value.
const comparable = (value: unknown) => (typeof value === "boolean" ? Number(value) : value);

/** The keys of a change whose value differs from the one in force. */
function differences(current: Values, clean: Values): string[] {
  return Object.keys(clean).filter(
    (key) => !isDeepStrictEqual(comparable(getNested(current, key)), comparable(clean[key])),
  );
}

/** Shows what a change would do without saving it: old and new values, plus warnings. */
export function previewSettings(db: OfficeDb, partial: Values, base?: OfficeSettings) {
  const current = activeSettingsDict(db, base);
  const clean = validatePartial(partial, activeSettings(db, base));
  const schema = settingsSchema(activeSettings(db, base));
  const changes: SettingChange[] = differences(current, clean).map((key) => ({
    key,
    old: getNested(current, key),
    new: clean[key],
    apply: (schema[key] ?? schema[`${key}_usd`])!.apply,
    ok: true,
    reason: null,
  }));
  const warnings = changes.some((change) => change.key === "market.bar_timeframe")
    ? ["Caution: changing the timeframe requires care with the k coefficients."]
    : [];
  return { changes, warnings };
}

/** Throws when the reason for the change is empty. */
function requireReason(reason: string): void {
  if (!reason.trim()) throw new SettingsValidationError(["The reason is required"]);
}

/** Keys that need `confirm`. */
function capitalKeys(keys: string[], settings: OfficeSettings): string[] {
  const schema = settingsSchema(settings);
  return keys.filter((key) => schema[key]?.capital);
}

/** Writes one version row and its `settings.updated` event, unless the account could not start with it. */
function saveVersion(
  db: OfficeDb,
  base: OfficeSettings,
  change: { before: Values; after: Values; reason: string; keys: string[]; actor: string },
): number {
  const { before, after, reason, keys, actor } = change;
  const result = officeSettingsSchema.safeParse(withOverrides(base, after));
  if (!result.success) {
    throw new SettingsValidationError(result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`));
  }
  const version = insertSettingsVersion(db, { actor, reason, before, after });
  db.eventLog?.append({
    type: "settings.updated",
    subject: `settings:${version}`,
    payload: { version, updated_by: actor, reason, keys },
    actor,
  });
  return version;
}

/** Saves a change as a new version, with who made it and why. */
export function updateSettings(db: OfficeDb, partial: Values, save: Save, base = officeSettingsSchema.parse({})) {
  return db.transaction(() => {
    const settings = activeSettings(db, base);
    const unconfirmed = capitalKeys(Object.keys(partial), settings);
    if (unconfirmed.length && !save.confirm) {
      throw new SettingsValidationError(unconfirmed.map((key) => `${key} requires confirm: true (capital action)`));
    }
    const clean = validatePartial(partial, settings);
    requireReason(save.reason);
    const current = activeSettingsDict(db, base);
    const keys = differences(current, clean);
    if (!keys.length) throw new SettingsValidationError(["No difference from the active settings"]);
    const row = latestSettingsVersion(db);
    const after: Values = row ? JSON.parse(row.after_json) : {};
    for (const key of keys) after[key] = clean[key];
    const before = Object.fromEntries(keys.map((key) => [key, getNested(current, key)]));
    const version = saveVersion(db, base, { before, after, reason: save.reason.trim(), keys, actor: save.actor });
    return { version, updated_ts: row?.ts ?? null, keys };
  });
}

/** Goes back to the settings of an old version, copied into a new one: the history is never rewritten. */
export function restoreSettings(db: OfficeDb, version: number, save: Save, base = officeSettingsSchema.parse({})) {
  return db.transaction(() => {
    const target = listSettingsVersions(db, 200).find((row) => row.version === version);
    const after: Values = target ? JSON.parse(target.after_json) : {};
    const keys = Object.keys(after);
    const unconfirmed = capitalKeys(keys, activeSettings(db, base));
    if (unconfirmed.length && !save.confirm) {
      throw new SettingsValidationError(
        unconfirmed.map((key) => `The restore touches ${key} and requires confirm: true (capital action)`),
      );
    }
    requireReason(save.reason);
    if (!target) throw new SettingsValidationError([`Settings version ${version} not found`]);
    const current = activeSettingsDict(db, base);
    const before = Object.fromEntries(keys.map((key) => [key, getNested(current, key)]));
    const reason = `Restore v${version}: ${save.reason.trim()}`;
    return { version: saveVersion(db, base, { before, after, reason, keys, actor: save.actor }) };
  });
}

/** Settings versions, newest first, each with the per-key changes it made. */
export function settingsHistory(db: OfficeDb, limit = 50) {
  return listSettingsVersions(db, limit).map((row) => {
    const before: Values = JSON.parse(row.before_json);
    const after: Values = JSON.parse(row.after_json);
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])];
    return {
      version: row.version,
      ts: row.ts,
      actor: row.actor,
      reason: row.reason,
      changes: keys.map((key) => ({ key, old: before[key] ?? null, new: after[key] ?? null })),
    };
  });
}
