import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as auth from "../../src/storage/auth.ts";

const PASSWORD = "correct horse battery";
// Made with Python's storage.auth.hash_password: existing passwords must still work.
const PYTHON_HASH =
  "822d1aaed00fd952d45c1caf7a7f8f6b7e2e970cf704eefadc5c056368d8ebfbef88ad4dbaabec7af7ea92c6e1b6da9b53e7b6b7cda90c5f475c3258e5f33f11";
const PYTHON_SALT = "5d71a271ac7a28af0227084dc8f0b00a";

/** A new temporary folder. */
const folder = () => mkdtempSync(join(tmpdir(), "ai-fund-"));
/** A clock stopped at this time. */
const at = (iso: string) => () => new Date(iso);

test("a password hash made by Python is verified", () => {
  assert.ok(auth.verifyPasswordHash(PASSWORD, PYTHON_HASH, PYTHON_SALT));
  assert.ok(!auth.verifyPasswordHash("wrong password", PYTHON_HASH, PYTHON_SALT));
  assert.ok(!auth.verifyPasswordHash(PASSWORD, PYTHON_HASH, "not hex"));
  assert.ok(!auth.verifyPasswordHash(PASSWORD, "short", PYTHON_SALT));
});

test("hashes are salted", () => {
  const [first, second] = [auth.hashPassword(PASSWORD), auth.hashPassword(PASSWORD)];
  assert.notDeepEqual(first, second);
  assert.ok(auth.verifyPasswordHash(PASSWORD, ...first));
});

test("setup happens once, then the password is checked", () => {
  const db = auth.openAuthDb(join(folder(), "control.db"));
  assert.equal(auth.hasPassword(db), false);
  assert.equal(auth.getUserId(db), null);
  assert.equal(auth.verifyPassword(db, PASSWORD), false);
  auth.createPassword(db, PASSWORD);
  assert.equal(auth.hasPassword(db), true);
  assert.equal(auth.verifyPassword(db, PASSWORD), true);
  assert.equal(auth.verifyPassword(db, "wrong password"), false);
  assert.throws(() => auth.createPassword(db, "another password"), /UNIQUE/);
});

test("sessions are stored hashed, slide, expire and can be ended", () => {
  const path = join(folder(), "control.db");
  const db = auth.openAuthDb(path);
  auth.createPassword(db, PASSWORD);
  const user = auth.getUserId(db)!;
  const session = auth.createSession(db, user, 30, at("2026-12-01T00:00:00Z"));
  assert.equal(readFileSync(path).includes(session), false);
  assert.equal(auth.validateSession(db, session, at("2026-12-30T00:00:00Z")), true); // extends it
  assert.equal(auth.validateSession(db, session, at("2027-01-20T00:00:00Z")), true);
  assert.equal(auth.validateSession(db, session, at("2027-03-01T00:00:00Z")), false);
  assert.deepEqual(db.all("SELECT * FROM sessions"), []);

  const other = auth.createSession(db, user);
  auth.deleteSession(db, other);
  assert.equal(auth.validateSession(db, other), false);
  assert.equal(auth.validateSession(db, auth.createSession(db, user, -1)), false);
  assert.equal(auth.validateSession(db, "unknown"), false);
});

test("a session written by Python is read", () => {
  const db = auth.openAuthDb(join(folder(), "control.db"));
  auth.createPassword(db, PASSWORD);
  const session = auth.createSession(db, auth.getUserId(db)!);
  db.run("UPDATE sessions SET expires_at = ?", "2999-01-01T10:00:00.123456+00:00");
  assert.equal(auth.validateSession(db, session), true);
});

test("control.db is readable by its owner only, also when it was not before", () => {
  const path = join(folder(), "control.db");
  auth.openAuthDb(path).close();
  assert.equal(statSync(path).mode & 0o777, 0o600);
  chmodSync(path, 0o644);
  auth.openAuthDb(path).close();
  assert.equal(statSync(path).mode & 0o777, 0o600);
});

test("tokens are private, kept, and an empty file is replaced", () => {
  const dir = join(folder(), "data");
  assert.equal(auth.readInternalToken(dir), null);
  const internal = auth.ensureInternalToken(dir);
  const readOnly = auth.ensureReadOnlyToken(dir);
  assert.match(internal, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(internal, readOnly);
  assert.equal(statSync(join(dir, "internal-token")).mode & 0o777, 0o600);
  assert.equal(statSync(join(dir, "read-only-token")).mode & 0o777, 0o600);
  assert.equal(auth.ensureInternalToken(dir), internal);
  assert.equal(auth.ensureReadOnlyToken(dir), readOnly);
  assert.equal(auth.readInternalToken(dir), internal);

  writeFileSync(join(dir, "internal-token"), "");
  assert.equal(auth.readInternalToken(dir), null);
  assert.ok(auth.ensureInternalToken(dir));
});

test("the reset file deletes password and sessions once", () => {
  const dir = folder();
  const db = auth.openAuthDb(join(dir, "control.db"));
  auth.createPassword(db, PASSWORD);
  const session = auth.createSession(db, auth.getUserId(db)!);
  assert.equal(auth.handleResetPassword(dir), false);
  writeFileSync(join(dir, "reset-password"), "");
  assert.equal(auth.handleResetPassword(dir), true);
  assert.equal(existsSync(join(dir, "reset-password")), false);
  assert.equal(auth.hasPassword(db), false);
  assert.equal(auth.validateSession(db, session), false);
});

test("five login attempts per address and minute; a success clears them", () => {
  const start = at("2026-12-30T10:00:00Z");
  const results = Array.from({ length: 7 }, () => auth.startLoginAttempt("1.1.1.1", start));
  assert.deepEqual(results, [true, true, true, true, true, false, false]);
  assert.equal(auth.startLoginAttempt("2.2.2.2", start), true);
  assert.equal(auth.startLoginAttempt("1.1.1.1", at("2026-12-30T10:00:59Z")), false);
  assert.equal(auth.startLoginAttempt("1.1.1.1", at("2026-12-30T10:01:00Z")), true);
  for (let i = 0; i < 5; i++) auth.startLoginAttempt("3.3.3.3", start);
  auth.clearLoginFailures("3.3.3.3");
  assert.equal(auth.startLoginAttempt("3.3.3.3", start), true);
});
