import assert from "node:assert/strict";
import { test } from "node:test";
import { officeSettingsSchema } from "../../src/config/office-settings.ts";
import {
  activeGateLimits, activeLimits, LimitsValidationError, riskLimitsHistory, RULE_METADATA, THRESHOLDS,
  updateRiskLimits,
} from "../../src/execution/risk-limits.ts";
import { RULE_KEYS } from "../../src/execution/risk-gate.ts";
import { type NewEvent, openOfficeDb } from "../../src/storage/office-db.ts";
import { insertRiskLimitsVersion, listInbox, listRiskLimitsVersions } from "../../src/storage/office/versions.ts";

const defaults = officeSettingsSchema.parse({}).limits;

/** A test database with recorded events. */
function open() {
  const db = openOfficeDb(":memory:");
  const events: NewEvent[] = [];
  db.eventLog = { append: (event) => events.push(event) };
  /** Saves new risk limits. */
  const save = (partial: Record<string, unknown>, reason = "test") =>
    updateRiskLimits(db, defaults, partial, reason, "luca");
  return { db, events, save };
}

test("without changes the settings are version 0 with every rule on", () => {
  const active = activeLimits(open().db, defaults);
  assert.equal(active.version, 0);
  assert.equal(active.updated_by, null);
  assert.equal(active.limits.max_risk_per_trade_fraction, 0.01);
  assert.equal(active.limits.max_open_positions, 30);
  for (const key of RULE_KEYS) assert.equal(active.limits[key], true);
});

test("a change is a new version with before and after, an inbox entry and an event", () => {
  const { db, events, save } = open();
  const active = save({ max_position_fraction: 0.12 }, "more space");
  assert.equal(active.version, 1);
  assert.equal(active.limits.max_position_fraction, 0.12);
  assert.equal(active.limits.max_sector_fraction, 0.3);
  const [last] = riskLimitsHistory(db);
  assert.equal(last!.actor, "luca");
  assert.equal(last!.reason, "more space");
  assert.deepEqual(last!.before, { max_position_fraction: 0.1 });
  assert.deepEqual(last!.after, { max_position_fraction: 0.12 });
  assert.deepEqual(listInbox(db).map((row) => row.kind), ["risk_limits_updated"]);
  assert.match(listInbox(db)[0]!.text, /max_position_fraction 0.1 → 0.12/);
  assert.equal(events[0]!.type, "risk_limits.updated");
  assert.deepEqual((events[0]!.payload as { after: unknown }).after, { max_position_fraction: 0.12 });

  save({ max_open_positions: 15 });
  assert.equal(activeLimits(db, defaults).version, 2);
  assert.deepEqual(riskLimitsHistory(db).map((row) => row.version), [2, 1]);
});

test("a change that cannot be saved writes nothing", async (t) => {
  const wrong: [string, Record<string, unknown>, string?][] = [
    ["risk too high", { max_risk_per_trade_fraction: 0.06 }],
    ["risk zero", { max_risk_per_trade_fraction: 0 }],
    ["reward / risk under 1", { min_risk_reward_ratio: 0.9 }],
    ["negative reserve", { min_cash_reserve_fraction: -0.01 }],
    ["no positions", { max_open_positions: 0 }],
    ["half a position", { max_open_positions: 2.5 }],
    ["not a number", { max_position_fraction: "high" }],
    ["NaN", { max_position_fraction: Number.NaN }],
    ["a boolean as a number", { max_open_positions: true }],
    ["unknown limit", { unknown_limit: 1 }],
    ["rule switch not a boolean", { "rule.no_short.enabled": "yes", max_position_fraction: 0.11 }],
    ["nothing", {}],
    ["no reason", { max_open_positions: 10 }, "  "],
    ["no difference", { max_open_positions: 30 }],
  ];
  for (const [name, partial, reason] of wrong) {
    await t.test(name, () => {
      const { db, events, save } = open();
      assert.throws(() => save(partial, reason), LimitsValidationError);
      assert.deepEqual(listRiskLimitsVersions(db), []);
      assert.deepEqual(listInbox(db), []);
      assert.deepEqual(events, []);
    });
  }
});

test("bounds are inclusive and the cash reserve can be zero", () => {
  const { db, save } = open();
  assert.equal(THRESHOLDS.max_risk_per_trade_fraction.max, 0.05);
  assert.equal(THRESHOLDS.min_cash_reserve_fraction.min, 0);
  assert.equal(THRESHOLDS.min_risk_reward_ratio.min, 1);
  save({ max_risk_per_trade_fraction: 0.05, min_cash_reserve_fraction: 0 });
  assert.equal(activeLimits(db, defaults).limits.max_risk_per_trade_fraction, 0.05);
});

test("the gate reads the last version, switches included", () => {
  const { db, save } = open();
  assert.equal(activeGateLimits(db, defaults).maxPositionSize.toString(), "0.1");
  save({ max_position_fraction: 0.05, "rule.no_short.enabled": false });
  const limits = activeGateLimits(db, defaults);
  assert.equal(limits.maxPositionSize.toString(), "0.05");
  assert.equal(limits.enabled["rule.no_short.enabled"], false);
  assert.equal(limits.enabled["rule.risk_reward.enabled"], true);
  save({ "rule.no_short.enabled": true });
  assert.equal(activeGateLimits(db, defaults).enabled["rule.no_short.enabled"], true);
});

test("an old version without switches reads as all on, and a broken one is not read as no limit", () => {
  const { db } = open();
  insertRiskLimitsVersion(db, { actor: "luca", reason: "old", before: {}, after: { max_position_fraction: 0.12 } });
  assert.equal(activeGateLimits(db, defaults).enabled["rule.risk_reward.enabled"], true);
  insertRiskLimitsVersion(db, { actor: "luca", reason: "broken", before: {}, after: { max_position_fraction: "x" } });
  assert.throws(() => activeGateLimits(db, defaults));
});

test("every threshold belongs to a rule shown in the cockpit", () => {
  const shown = Object.values(RULE_METADATA).flatMap((rule) => rule.thresholds);
  assert.deepEqual(shown.sort(), Object.keys(THRESHOLDS).sort());
  assert.ok(RULE_METADATA["rule.system_halt.enabled"].locked);
});
