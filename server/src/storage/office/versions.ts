/** Versioned risk limits, settings and prompts, plus backups, portfolio snapshots and the inbox. */
import { systemClock, toIso } from "../../clock.ts";
import type { OfficeDb } from "../office-db.ts";
import { jsonText } from "./json-text.ts";

/** A version of the risk limits or of the settings. */
export type VersionRow = {
  version: number;
  ts: string;
  actor: string;
  reason: string;
  before_json: string;
  after_json: string;
};
export type PromptVersionRow = {
  id: number;
  agent: string;
  version: number;
  ts: string;
  actor: string;
  reason: string;
  text: string;
  chars: number;
};
export type BackupRecordRow = { name: string; ts: string; size_bytes: number };
export type PortfolioSnapshotRow = { ts: string; equity: number; cash: number; positions_json: string };
export type InboxRow = { id: number; ts: string; kind: string; text: string; read: number };

type Change = { actor: string; reason: string; before: object; after: object; ts?: string };

/** Saves a new numbered version of a change and returns its number. */
function insertVersion(db: OfficeDb, table: "risk_limits_versions" | "settings_versions", change: Change): number {
  return db.transaction(() => {
    const { version } = db.get<{ version: number }>(`SELECT COALESCE(MAX(version), 0) + 1 AS version FROM ${table}`)!;
    db.run(
      `INSERT INTO ${table} (version, ts, actor, reason, before_json, after_json) VALUES (?, ?, ?, ?, ?, ?)`,
      version, change.ts ?? toIso(systemClock()), change.actor, change.reason,
      JSON.stringify(change.before), JSON.stringify(change.after),
    );
    return version;
  });
}

/** Records a change of the risk limits and returns its version. */
export function insertRiskLimitsVersion(db: OfficeDb, change: Change): number {
  return insertVersion(db, "risk_limits_versions", change);
}

/** The current version of the risk limits, or `null` when they never changed. */
export function latestRiskLimitsVersion(db: OfficeDb): VersionRow | null {
  return db.get<VersionRow>("SELECT * FROM risk_limits_versions ORDER BY version DESC LIMIT 1") ?? null;
}

/** The history of the risk limits, newest first. */
export function listRiskLimitsVersions(db: OfficeDb, limit = 50): VersionRow[] {
  return db.all<VersionRow>("SELECT * FROM risk_limits_versions ORDER BY version DESC LIMIT ?", limit);
}

/** Records a change of the settings and returns its version. */
export function insertSettingsVersion(db: OfficeDb, change: Change): number {
  return insertVersion(db, "settings_versions", change);
}

/** The current version of the settings, or `null`. */
export function latestSettingsVersion(db: OfficeDb): VersionRow | null {
  return db.get<VersionRow>("SELECT * FROM settings_versions ORDER BY version DESC LIMIT 1") ?? null;
}

/** The history of the settings, newest first. */
export function listSettingsVersions(db: OfficeDb, limit = 50): VersionRow[] {
  return db.all<VersionRow>("SELECT * FROM settings_versions ORDER BY version DESC LIMIT ?", limit);
}

/** Records a new prompt of an agent and returns `[version, characters]`. */
export function insertPromptVersion(db: OfficeDb, prompt: {
  agent: string;
  actor: string;
  reason: string;
  text: string;
  ts?: string;
}): [number, number] {
  return db.transaction(() => {
    const { version } = db.get<{ version: number }>(
      "SELECT COALESCE(MAX(version), 0) + 1 AS version FROM prompt_versions WHERE agent = ?", prompt.agent,
    )!;
    const chars = Array.from(prompt.text).length;
    db.run(
      "INSERT INTO prompt_versions (agent, version, ts, actor, reason, text, chars) VALUES (?, ?, ?, ?, ?, ?, ?)",
      prompt.agent, version, prompt.ts ?? toIso(systemClock()), prompt.actor, prompt.reason, prompt.text, chars,
    );
    return [version, chars];
  });
}

/** The current stored prompt of an agent, or `null`. */
export function latestPromptVersion(db: OfficeDb, agent: string): PromptVersionRow | null {
  return db.get<PromptVersionRow>(
    "SELECT * FROM prompt_versions WHERE agent = ? ORDER BY version DESC LIMIT 1", agent,
  ) ?? null;
}

/** The prompt history of an agent, newest first. */
export function listPromptVersions(db: OfficeDb, agent: string, limit = 50): PromptVersionRow[] {
  return db.all<PromptVersionRow>(
    "SELECT * FROM prompt_versions WHERE agent = ? ORDER BY version DESC LIMIT ?", agent, limit,
  );
}

/** Records a backup file. */
export function insertBackupRecord(db: OfficeDb, record: { name: string; sizeBytes: number; ts?: string }): void {
  db.run(
    "INSERT OR REPLACE INTO backup_records (name, ts, size_bytes) VALUES (?, ?, ?)",
    record.name, record.ts ?? toIso(systemClock()), record.sizeBytes,
  );
}

/** Forgets a backup whose file has been removed. */
export function deleteBackupRecord(db: OfficeDb, name: string): void {
  db.run("DELETE FROM backup_records WHERE name = ?", name);
}

/** Known backups, newest first. */
export function listBackupRecords(db: OfficeDb, limit = 50): BackupRecordRow[] {
  return db.all<BackupRecordRow>("SELECT * FROM backup_records ORDER BY ts DESC LIMIT ?", limit);
}

/** Records equity, cash and positions at one moment. */
export function insertPortfolioSnapshot(db: OfficeDb, snapshot: {
  equity: number;
  cash: number;
  positions?: unknown[] | string;
  ts?: string;
}): void {
  db.run(
    "INSERT OR REPLACE INTO portfolio_snapshots (ts, equity, cash, positions_json) VALUES (?, ?, ?, ?)",
    snapshot.ts ?? toIso(systemClock()), snapshot.equity, snapshot.cash, jsonText(snapshot.positions ?? "[]"),
  );
}

/** The last portfolio snapshot, or `null`. */
export function latestPortfolioSnapshot(db: OfficeDb): PortfolioSnapshotRow | null {
  return db.get<PortfolioSnapshotRow>("SELECT * FROM portfolio_snapshots ORDER BY ts DESC LIMIT 1") ?? null;
}

/** Puts a message for Luca in the inbox. */
export function addInbox(db: OfficeDb, item: { kind: string; text: string; ts?: string }): number {
  return db.run(
    "INSERT INTO inbox (ts, kind, text, read) VALUES (?, ?, ?, 0)",
    item.ts ?? toIso(systemClock()), item.kind, item.text,
  ).id;
}

/** True when an error starting with `title` is already in the inbox, read or not. */
export function hasInboxError(db: OfficeDb, title: string): boolean {
  return db.get("SELECT 1 FROM inbox WHERE kind = 'error' AND text LIKE ?", `${title}%`) !== undefined;
}

/** Inbox messages, newest first. */
export function listInbox(db: OfficeDb, unreadOnly = false, limit = 50): InboxRow[] {
  const where = unreadOnly ? " WHERE read = 0" : "";
  return db.all<InboxRow>(`SELECT * FROM inbox${where} ORDER BY ts DESC, id DESC LIMIT ?`, limit);
}

/** Marks one inbox message as read. */
export function markInboxRead(db: OfficeDb, itemId: number): void {
  db.run("UPDATE inbox SET read = 1 WHERE id = ?", itemId);
}

/** True when the database is larger than `thresholdMb`; leaves one unread inbox alert about it. */
export function checkDbSizeAlert(db: OfficeDb, thresholdMb: number, ts?: string): boolean {
  if (thresholdMb <= 0) return false;
  const sizeBytes = db.sizeBytes();
  if (sizeBytes <= thresholdMb * 1024 * 1024) return false;
  if (!db.get("SELECT id FROM inbox WHERE kind = 'db_size' AND read = 0 LIMIT 1")) {
    const sizeMb = (sizeBytes / (1024 * 1024)).toFixed(2);
    addInbox(db, {
      kind: "db_size",
      text: `DB size alert: ${sizeMb} MB exceeds configured threshold of ${thresholdMb} MB`,
      ts,
    });
  }
  return true;
}
