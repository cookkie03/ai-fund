/** Settings, prompts and backup. */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { openOfficeDb } from "../../../src/storage/office-db.ts";
import { commandDesk } from "./desk.ts";

test("a capital setting needs confirm; a save applies and can be restored", async () => {
  const desk = commandDesk();
  const change = { changes: { approval_mode: "manual" }, reason: "careful" };
  const preview = await desk.run("update_settings", { ...change, dry_run: true });
  assert.equal((preview.data.changes as unknown[]).length, 1);

  assert.match((await desk.run("update_settings", change)).reasons[0]!, /requires confirm: true/);
  assert.equal(desk.count("settings_versions"), 0);

  const saved = await desk.run("update_settings", { ...change, confirm: true });
  assert.equal(saved.data.version, 1);
  assert.equal(desk.office.settings.approval_mode, "manual");

  const restore = { version: 1, reason: "back" };
  assert.match((await desk.run("restore_settings", restore)).reasons[0]!, /restore touches approval_mode/);
  assert.equal((await desk.run("restore_settings", { ...restore, confirm: true })).data.version, 2);
  assert.equal(desk.calls.filter((call) => call === "applySettings").length, 2);
});

test("a prompt is previewed, saved as a version and restored", async () => {
  const desk = commandDesk();
  const edit = { agent: "pm", text: "Be careful", reason: "test" };
  const preview = await desk.run("update_prompt", { ...edit, dry_run: true });
  assert.match(preview.data.diff as string, /Be careful/);
  assert.equal(desk.count("prompt_versions"), 0);

  assert.deepEqual((await desk.run("update_prompt", edit)).data, { agent: "portfolio_manager", version: 1, chars: 10 });
  const restored = await desk.run("restore_prompt", { agent: "pm", version: 1, reason: "again" });
  assert.equal(restored.data.version, 2);
  assert.match((await desk.run("restore_prompt", { agent: "pm", version: 7, reason: "x" })).reasons[0]!, /not found/);
  assert.deepEqual((await desk.run("update_prompt", { ...edit, reason: " " })).reasons, ["The reason is required"]);
});

test("backup_db writes a file and records it", async (t) => {
  const folder = mkdtempSync(join(tmpdir(), "commands-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const desk = commandDesk({ db: openOfficeDb(join(folder, "office.db")) });
  const { ok, data, reasons } = await desk.run("backup_db");
  assert.equal(ok, true, reasons.join());
  assert.ok(existsSync(join(folder, "backups", data.name as string)));
  assert.equal(desk.count("backup_records"), 1);
  assert.ok(desk.types().includes("health.changed"));
});
