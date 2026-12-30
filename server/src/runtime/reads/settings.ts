/** Settings, agent configs and prompts as the cockpit reads them. */
import { resolveAgentLlm, type OfficeSettings, officeSettingsSchema } from "../../config/office-settings.ts";
import { type SettingType, settingsSchema } from "../../config/settings-schema.ts";
import { activeSettings, activeSettingsDict, getNested } from "../../config/settings-store.ts";
import { loadPrompt, normalizeAgentName } from "../../prompts/loader.ts";
import {
  latestPromptVersion, latestSettingsVersion, listPromptVersions,
} from "../../storage/office/versions.ts";
import type { ReadContext } from "../types.ts";

/** The settings the account runs with now: those of the start, with the saved "live" changes applied. */
export function runningSettings(context: ReadContext): OfficeSettings {
  const row = latestSettingsVersion(context.db);
  if (!row) return context.settingsAtStart;
  const saved = activeSettings(context.db);
  const schema = settingsSchema(saved);
  const running: any = structuredClone(context.settingsAtStart);
  for (const savedKey of Object.keys(JSON.parse(row.after_json))) {
    const spec = schema[savedKey] ?? schema[`${savedKey}_usd`];
    if (spec?.apply !== "live") continue;
    const path = savedKey.replace(/_usd$/, "").split(".");
    const parent = path.slice(0, -1).reduce((object, part) => object[part], running);
    parent[path.at(-1)!] = getNested(saved, path.join("."));
  }
  return officeSettingsSchema.parse(running);
}

/** A stored setting: a number, a text, a switch, a list of tickers or a map of thresholds. */
export type SettingValue = string | number | boolean | null | string[] | Record<string, number>;
export type SettingItem = {
  key: string;
  label: string;
  description: string;
  type: SettingType;
  value: SettingValue;
  running: SettingValue;
  default: SettingValue;
  min: number | null;
  max: number | null;
  options: readonly string[] | null;
  unit: string | null;
  apply: "live" | "restart";
  capital: boolean;
  overridden: boolean;
  /** Only for agent settings: the model and endpoint in use, null for the other keys of an agent. */
  resolved?: string | null;
};
export type SettingsSection = { id: string; title: string; items: SettingItem[] };

/** How the cockpit shows a stored value: an empty model or endpoint is "default", no budget is "". */
function shownValue(key: string, value: unknown): SettingValue {
  if (/^agents\..+\.(model|endpoint)$/.test(key)) return (value || "default") as string;
  if (/^agents\..+\.daily_budget_usd$/.test(key)) return (value ?? "") as number | "";
  return value as SettingValue;
}

const SECTION_TITLES: Record<string, string> = {
  market: "Market and hours",
  agents: "Agents",
  data: "Data and storage",
  alerts: "Alerts",
};

/**
 * Every editable setting by section. `value` is what is saved, `running` what the account uses now:
 * they differ for a change listed in `pending_restart`.
 */
export function settings(context: ReadContext) {
  const factory = officeSettingsSchema.parse({});
  const saved = activeSettingsDict(context.db, factory);
  const running = runningSettings(context);
  const row = latestSettingsVersion(context.db);
  const overridden = new Set(Object.keys(row ? JSON.parse(row.after_json) : {}));
  const sections = new Map(
    ["market", "agents", "data"].map((id): [string, SettingsSection] => [
      id, { id, title: SECTION_TITLES[id]!, items: [] },
    ]),
  );
  const pending: string[] = [];

  for (const [key, spec] of Object.entries(settingsSchema(activeSettings(context.db, factory)))) {
    const path = key.replace(/(\.daily_budget)_usd$/, "$1"); // the cockpit speaks dollars
    const value = shownValue(key, getNested(saved, path));
    const inForce = shownValue(key, getNested(running, path));
    const waits = spec.apply === "restart" && JSON.stringify(value) !== JSON.stringify(inForce);
    if (waits) pending.push(key);
    let section = sections.get(spec.section);
    if (!section) {
      section = { id: spec.section, title: SECTION_TITLES[spec.section] ?? spec.section, items: [] };
      sections.set(spec.section, section);
    }
    const agent = /^agents\.([^.]+)\./.exec(key)?.[1];
    let resolved: string | null | undefined;
    if (agent) {
      resolved = null;
      if (/\.(model|endpoint)$/.test(key)) {
        const [model, endpoint] = resolveAgentLlm(running, agent, context.env);
        resolved = model && endpoint ? `${model} @ ${endpoint}` : model || endpoint || "—";
      }
    }
    section.items.push({
      key,
      label: spec.label,
      description: spec.description,
      type: spec.type,
      value,
      running: inForce,
      default: shownValue(key, getNested(factory, path)),
      min: spec.min ?? null,
      max: spec.max ?? null,
      options: spec.options ?? null,
      unit: spec.unit ?? null,
      apply: spec.apply,
      capital: spec.capital ?? false,
      overridden: overridden.has(key),
      ...(resolved === undefined ? {} : { resolved }),
    });
  }
  return {
    version: row?.version ?? 0,
    updated_ts: row?.ts ?? null,
    updated_by: row?.actor ?? null,
    pending_restart: pending,
    sections: [...sections.values()],
  };
}

/** The model, budget, spend of today and prompt version of each configured agent. */
export function agentConfigs(context: ReadContext) {
  const running = runningSettings(context);
  const today = context.clock().toISOString().slice(0, 10);
  return Object.entries(running.agents).map(([agent, config]) => {
    const spent = context.db.get<{ total: number | null }>(
      "SELECT SUM(cost) AS total FROM llm_calls WHERE agent = ? AND ts LIKE ?", agent, `${today}%`,
    );
    const prompt = latestPromptVersion(context.db, agent);
    const [model, endpoint] = resolveAgentLlm(running, agent, context.env);
    return {
      agent,
      role: agent,
      model: config.model,
      endpoint: config.endpoint,
      resolved_model: model,
      resolved_endpoint: endpoint,
      effort: config.effort,
      daily_budget_usd: config.daily_budget ?? null,
      today_cost: Number(spent?.total ?? 0),
      prompt_version: prompt?.version ?? 0,
      prompt_updated_ts: prompt?.ts ?? null,
    };
  });
}

/** The prompt an agent works with now; an agent without one is an error. */
export function prompt(context: ReadContext, args: { agent: string }) {
  const agent = normalizeAgentName(args.agent);
  const stored = latestPromptVersion(context.db, agent);
  const loaded = loadPrompt(agent, { latestVersion: () => stored });
  return {
    agent,
    version: loaded.version,
    text: loaded.text,
    updated_ts: stored?.ts ?? null,
    updated_by: stored?.actor ?? null,
    reason: stored ? stored.reason : "Default file prompt",
    is_default: loaded.fromFile,
  };
}

/** The saved versions of an agent's prompt, newest first. */
export function promptHistory(context: ReadContext, args: { agent: string; limit?: number }) {
  return listPromptVersions(context.db, normalizeAgentName(args.agent), args.limit ?? 50).map((row) => ({
    version: row.version,
    ts: row.ts,
    actor: row.actor,
    reason: row.reason,
    chars: row.chars,
  }));
}
