import assert from "node:assert/strict";
import { test } from "node:test";
import { officeSettingsSchema } from "../../src/config/office-settings.ts";
import { settingsSchema } from "../../src/config/settings-schema.ts";
import {
  activeSettings, activeSettingsDict, getNested, previewSettings, restoreSettings, type Save, settingsHistory,
  SettingsValidationError, updateSettings, validatePartial,
} from "../../src/config/settings-store.ts";
import { ROUTES } from "../../src/data/routes.ts";
import { type NewEvent, openOfficeDb } from "../../src/storage/office-db.ts";
import { insertSettingsVersion, listSettingsVersions } from "../../src/storage/office/versions.ts";

const defaults = officeSettingsSchema.parse({});
const schema = settingsSchema(defaults);
const save: Save = { reason: "test", actor: "luca" };
/** A new empty database in memory. */
const open = () => openOfficeDb(":memory:");
/** Asserts that the work throws a settings error with this message. */
const rejects = (work: () => unknown, message: RegExp) =>
  assert.throws(work, (error) => error instanceof SettingsValidationError && message.test(error.message));

/** Every leaf of the settings as a dotted path; a list is one leaf. */
function leaves(value: unknown, path = ""): string[] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return [path];
  return Object.entries(value).flatMap(([key, child]) => leaves(child, path ? `${path}.${key}` : key));
}

test("every setting except the risk limits can be edited", () => {
  const missing = leaves(defaults).filter((leaf) => {
    if (leaf.startsWith("limits.")) return false;
    const key = leaf.replace(/^(agents\..+\.daily_budget)$/, "$1_usd");
    // A "map" row covers its entries.
    const parent = key.slice(0, key.lastIndexOf("."));
    return !schema[key] && schema[parent]?.type !== "map";
  });
  assert.deepEqual(missing, []);
  // Agents without a budget or a runtime in the defaults are editable too.
  for (const agent of Object.keys(defaults.agents)) {
    for (const field of ["runtime", "model", "endpoint", "effort", "daily_budget_usd"]) {
      assert.ok(schema[`agents.${agent}.${field}`], `${agent}.${field}`);
    }
  }
});

test("every row points at a setting and has a label and a description", () => {
  for (const [key, spec] of Object.entries(schema)) {
    assert.ok(spec.label && spec.description, key);
    if (!key.startsWith("agents.")) assert.notEqual(getNested(defaults, key), null, key);
    assert.doesNotMatch(spec.description, /openbb|office\.toml|fmp|tradingeconomics/i, key);
  }
});

test("each vendor setting names the vendors that exist", () => {
  for (const [kind, route] of Object.entries(ROUTES)) {
    for (const name of route.vendors) assert.match(schema[`data.vendor.${kind}`]!.description, new RegExp(name), kind);
  }
});

test("a wrong value is refused", async (t) => {
  const wrong: [string, unknown][] = [
    ["alerts.price.atr_k", "a lot"], ["alerts.price.atr_k", 99], ["alerts.price.atr_k", Number.NaN],
    ["schedule.market_open", "25:99"], ["market.bar_timeframe", "2h"], ["max_parallel", 0], ["max_parallel", ""],
    ["max_parallel", null], ["max_parallel", "4.5"], ["agents.bridge.runtime", "other"],
    ["agents.bridge.effort", "max"], ["agents.bridge.model", " "], ["agents.bridge.daily_budget_usd", -1],
    ["starter_watchlist", "AAPL"], ["starter_watchlist", [""]], ["alerts.market_shock.thresholds", { SPY: 0 }],
    ["alerts.market_shock.thresholds", ["SPY"]], ["agents.nobody.model", "x"],
    ["agents.bridge.system_prompt_path", "x"], ["limits.max_open_positions", 5], ["__proto__", 1],
  ];
  for (const [key, value] of wrong) {
    await t.test(`${key} = ${JSON.stringify(value)}`, () => {
      rejects(() => validatePartial(Object.fromEntries([[key, value]])), /./);
    });
  }
});

test("accepted values are converted", () => {
  const change = {
    max_parallel: "4", "alerts.price.atr_k": "2.5", "schedule.market_open": " 08:00 ", "market.bar_timeframe": "1w",
    "agents.bridge.daily_budget_usd": "", "agents.bridge.endpoint": "", starter_watchlist: [" aapl", "AAPL", "msft"],
    "alerts.market_shock.thresholds": { qqq: "0.03" },
  };
  assert.deepEqual(validatePartial(change), {
    max_parallel: 4, "alerts.price.atr_k": 2.5, "schedule.market_open": "08:00", "market.bar_timeframe": "1w",
    "agents.bridge.daily_budget": null, "agents.bridge.endpoint": "", starter_watchlist: ["AAPL", "MSFT"],
    "alerts.market_shock.thresholds": { QQQ: 0.03 },
  });
});

test("every wrong value is listed and nothing is saved", () => {
  const db = open();
  assert.throws(
    () => updateSettings(db, { max_parallel: 99, nope: 1, "news.interval_minutes": 30 }, save),
    (error) => error instanceof SettingsValidationError && error.reasons.length === 2,
  );
  assert.deepEqual(listSettingsVersions(db), []);
});

test("a save is a new version with its event, and needs a reason and a difference", () => {
  const db = open();
  const events: NewEvent[] = [];
  db.eventLog = { append: (event) => events.push(event) };
  rejects(() => updateSettings(db, { max_parallel: 5 }, { reason: " ", actor: "luca" }), /reason is required/);
  rejects(() => updateSettings(db, { max_parallel: 3 }, save), /No difference/);
  rejects(() => updateSettings(db, { "alerts.price.enabled": 1 }, save), /No difference/);
  rejects(() => updateSettings(db, {}, save), /No setting to modify/);

  const saved = updateSettings(db, { max_parallel: 5, "agents.bridge.daily_budget_usd": 7 }, save);
  assert.deepEqual(saved, { version: 1, updated_ts: null, keys: ["max_parallel", "agents.bridge.daily_budget"] });
  assert.equal(activeSettings(db).max_parallel, 5);
  assert.equal(activeSettings(db).agents.bridge!.daily_budget, 7);
  assert.equal(events[0]!.type, "settings.updated");
  assert.deepEqual(events[0]!.payload, { version: 1, updated_by: "luca", reason: "test", keys: saved.keys });
  const [last] = settingsHistory(db);
  assert.deepEqual(last!.changes[0], { key: "max_parallel", old: 3, new: 5 });
});

test("a ticker can be added to and removed from the market shock thresholds", () => {
  const db = open();
  updateSettings(db, { "alerts.market_shock.thresholds": { SPY: 0.02, QQQ: 0.03 } }, save);
  assert.deepEqual(activeSettings(db).alerts.market_shock.thresholds, { SPY: 0.02, QQQ: 0.03 });
});

test("a change that touches capital needs an explicit confirmation", () => {
  const db = open();
  rejects(() => updateSettings(db, { approval_mode: "manual" }, save), /approval_mode requires confirm: true/);
  assert.deepEqual(listSettingsVersions(db), []);
  updateSettings(db, { approval_mode: "manual" }, { ...save, confirm: true });
  updateSettings(db, { max_parallel: 5 }, save);
  rejects(() => restoreSettings(db, 1, save), /restore touches approval_mode/);
  assert.deepEqual(restoreSettings(db, 1, { ...save, confirm: true }), { version: 3 });
});

test("restore brings back an old version as a new one", () => {
  const db = open();
  updateSettings(db, { scheduled_task_min_days: 2 }, save);
  updateSettings(db, { max_parallel: 8 }, save);
  assert.deepEqual(restoreSettings(db, 1, save), { version: 3 });
  assert.equal(activeSettings(db).max_parallel, 3);
  assert.equal(activeSettings(db).scheduled_task_min_days, 2);
  rejects(() => restoreSettings(db, 99, save), /Settings version 99 not found/);
});

test("a preview shows old and new and saves nothing", () => {
  const db = open();
  const { changes, warnings } = previewSettings(db, { "market.bar_timeframe": "15m", max_parallel: 3 });
  assert.deepEqual(changes, [
    { key: "market.bar_timeframe", old: "1h", new: "15m", apply: "restart", ok: true, reason: null },
  ]);
  assert.equal(warnings.length, 1);
  assert.deepEqual(listSettingsVersions(db), []);
});

test("settings stored by older versions load", () => {
  const db = open();
  const after = {
    "agents.bridge.daily_budget_usd": 4, "agents.bridge.system_prompt_path": "/old.md",
    "agents.bridge.api_key_env": "OTHER", "data.vendor.macro_calendar": "fmp,nasdaq", "gone.setting": 1,
    max_parallel: 99, "alerts.price.enabled": 0,
  };
  insertSettingsVersion(db, { actor: "luca", reason: "old", before: {}, after });
  const settings = activeSettings(db);
  assert.equal(settings.agents.bridge!.daily_budget, 4);
  assert.equal(settings.data.vendor.macro_calendar, "fmp,nasdaq");
  assert.equal(settings.max_parallel, 99);
  assert.equal(settings.alerts.price.enabled, false);
  assert.ok(!("gone" in settings));
});

test("unreadable saved settings fall back to the defaults, with every order waiting for an approval", () => {
  const db = open();
  insertSettingsVersion(db, { actor: "luca", reason: "x", before: {}, after: {} });
  db.run("UPDATE settings_versions SET after_json = 'not json'");
  assert.deepEqual(activeSettingsDict(db), { ...defaults, approval_mode: "manual" });
});
