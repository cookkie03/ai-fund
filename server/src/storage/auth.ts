/** The one user of the installation: password, browser sessions, API tokens, reset file, login limit. */
import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseIso, systemClock, toIso, type Clock } from "../clock.ts";
import { isFile } from "../config/paths.ts";
import { logger } from "../log.ts";
import { Database } from "./database.ts";

const log = logger("storage.auth");

export const SESSION_COOKIE_NAME = "ta_session";
const SESSION_TTL_DAYS = 30;
export const SESSION_TTL_SECONDS = SESSION_TTL_DAYS * 24 * 3600;
export const LOGIN_FAILURE_LIMIT = 5;
const LOGIN_FAILURE_WINDOW_MS = 60_000;

// One process: the login attempts of the last minute are kept in memory, per address.
const loginAttempts = new Map<string, number[]>();

/** Scrypt hash with a new salt, both in hexadecimal. */
export function hashPassword(password: string): [hash: string, salt: string] {
  const salt = randomBytes(16);
  return [scrypt(password, salt).toString("hex"), salt.toString("hex")];
}

/** Constant-time check of a password against its stored hash and salt. */
export function verifyPasswordHash(password: string, hashHex: string, saltHex: string): boolean {
  if (!/^([0-9a-fA-F]{2})*$/.test(saltHex)) return false;
  const actual = Buffer.from(scrypt(password, Buffer.from(saltHex, "hex")).toString("hex"));
  const expected = Buffer.from(hashHex);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** Opens `control.db` with the user and session tables, readable by its owner only. */
export function openAuthDb(path: string): Database {
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY,
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      password_salt TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      ip_address TEXT,
      FOREIGN KEY (user_id) REFERENCES users(id)
    );
  `);
  return db;
}

/** True once the first setup is done. */
export function hasPassword(db: Database): boolean {
  return db.get("SELECT 1 FROM users LIMIT 1") !== undefined;
}

/** The id of the user, or null before the setup. */
export function getUserId(db: Database): number | null {
  return db.get<{ id: number }>("SELECT id FROM users LIMIT 1")?.id ?? null;
}

/** Checks the password typed at login. */
export function verifyPassword(db: Database, password: string): boolean {
  const row = db.get("SELECT password_hash, password_salt FROM users LIMIT 1");
  return row !== undefined && verifyPasswordHash(password, row.password_hash, row.password_salt);
}

/** Saves the password of the first setup; a second one is an error. */
export function createPassword(db: Database, password: string): void {
  const [hash, salt] = hashPassword(password);
  db.run(
    "INSERT INTO users (username, password_hash, password_salt, created_at) VALUES (?, ?, ?, ?)",
    "admin", hash, salt, toIso(new Date()),
  );
}

/** Deletes the password and every session. */
export function deletePassword(db: Database): void {
  db.transaction(() => {
    db.run("DELETE FROM sessions"); // first: they reference the user
    db.run("DELETE FROM users");
  });
}

/** Starts a session and returns the cookie value; only its hash is stored. */
export function createSession(db: Database, userId: number, ttlDays = SESSION_TTL_DAYS, clock: Clock = systemClock): string {
  const sessionId = randomBytes(32).toString("base64url");
  const now = clock();
  db.run(
    "INSERT INTO sessions (id, user_id, created_at, expires_at, ip_address) VALUES (?, ?, ?, ?, ?)",
    sessionKey(sessionId), userId, toIso(now), toIso(daysAfter(now, ttlDays)), null,
  );
  return sessionId;
}

/** True when the session exists and has not expired; using it extends it. */
export function validateSession(db: Database, sessionId: string, clock: Clock = systemClock): boolean {
  const key = sessionKey(sessionId);
  const now = clock();
  const row = db.get<{ expires_at: string }>("SELECT expires_at FROM sessions WHERE id = ?", key);
  if (!row) return false;
  if (parseIso(row.expires_at) <= now) {
    db.run("DELETE FROM sessions WHERE id = ?", key);
    return false;
  }
  db.run("UPDATE sessions SET expires_at = ? WHERE id = ?", toIso(daysAfter(now, SESSION_TTL_DAYS)), key);
  return true;
}

/** Ends a session (logout). */
export function deleteSession(db: Database, sessionId: string): void {
  db.run("DELETE FROM sessions WHERE id = ?", sessionKey(sessionId));
}

/** The token that can do everything, for the CLI: created at first start. */
export function ensureInternalToken(dataDir: string): string {
  return ensureTokenFile(join(dataDir, "internal-token"));
}

/** The token for external agents, valid only for GET requests: created at first start. */
export function ensureReadOnlyToken(dataDir: string): string {
  return ensureTokenFile(join(dataDir, "read-only-token"));
}

/** The stored CLI token, or null when the engine never started in this data directory. */
export function readInternalToken(dataDir: string): string | null {
  return readToken(join(dataDir, "internal-token")) || null;
}

/** If the `reset-password` file exists, deletes the password and sessions, then the file. */
export function handleResetPassword(dataDir: string): boolean {
  const path = join(dataDir, "reset-password");
  if (!isFile(path)) return false;
  const db = openAuthDb(join(dataDir, "control.db"));
  try {
    deletePassword(db);
  } finally {
    db.close();
  }
  try {
    unlinkSync(path);
  } catch (error) {
    log.warning("The reset-password file could not be removed: the next start resets again", error);
  }
  return true;
}

/**
 * Counts one login attempt; false when the address has none left in the last minute.
 * It counts before the password is checked, so many requests sent at once cannot all pass.
 */
export function startLoginAttempt(ip: string, clock: Clock = systemClock): boolean {
  const now = clock().getTime();
  const recent = (loginAttempts.get(ip) ?? []).filter((time) => time > now - LOGIN_FAILURE_WINDOW_MS);
  const allowed = recent.length < LOGIN_FAILURE_LIMIT;
  if (allowed) recent.push(now);
  loginAttempts.set(ip, recent);
  return allowed;
}

/** A correct password clears the count of its address. */
export function clearLoginFailures(ip: string): void {
  loginAttempts.delete(ip);
}

/** The slow, salted fingerprint of a password, so the password itself is never stored. */
function scrypt(password: string, salt: Buffer): Buffer {
  return scryptSync(password, salt, 64, { N: 2 ** 14, r: 8, p: 1 });
}

/** Sessions are stored by hash: a leaked control.db does not yield usable cookies. */
function sessionKey(sessionId: string): string {
  return createHash("sha256").update(sessionId, "utf8").digest("hex");
}

/** The date that is this many days later. */
function daysAfter(date: Date, days: number): Date {
  return new Date(date.getTime() + days * 86_400_000);
}

/** The token stored in the file, or "" when the file does not exist. */
function readToken(path: string): string {
  return isFile(path) ? readFileSync(path, "utf8").trim() : "";
}

/** The token in the file; creates a new random one when it is missing or empty. */
function ensureTokenFile(path: string): string {
  const stored = readToken(path);
  if (stored) return stored;
  // Missing, or left empty by an interrupted write: an empty token must never be accepted.
  mkdirSync(dirname(path), { recursive: true });
  const token = randomBytes(32).toString("base64url");
  writeFileSync(path, token, { mode: 0o600 });
  chmodSync(path, 0o600);
  return token;
}
