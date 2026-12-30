import assert from "node:assert/strict";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createDbBackup } from "../../src/storage/backup.ts";
import { Database } from "../../src/storage/database.ts";

test("a manual backup lands next to the database, private and complete", () => {
  const volume = mkdtempSync(join(tmpdir(), "ai-fund-"));
  const db = new Database(join(volume, "office.db"));
  db.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (x); INSERT INTO t VALUES (7)");
  const result = createDbBackup(db);
  db.close();
  assert.match(result.name, /^backup_\d{8}_\d{6}_\d{6}\.db$/);
  const path = join(volume, "backups", result.name);
  assert.equal(statSync(path).size, result.size_bytes);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const copy = new Database(path);
  assert.deepEqual(copy.all("SELECT x FROM t"), [{ x: 7 }]);
  copy.close();
});
