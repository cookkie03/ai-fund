import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  decryptSecret, decryptToken, encryptSecret, encryptToken, last4, loadOrCreateMasterKey, masterKeyPath,
} from "../../src/storage/secret-crypto.ts";

// Made with Python's cryptography.fernet.Fernet: existing installations must stay readable.
const PYTHON_KEY = "OYwv6Ov8rHia2mj16cZFcYvBZHapgamdzic-F7h7L7M=";
const PYTHON_TOKEN =
  "gAAAAABrNPZLf8YnAQvpu-IvQ7Un80PALVDohJrkKCZiF4gOzzqMN12oSoFYntgxnQwlmSdabRv2u5McvfU0C3a6JQV83StYx8NHjfKQLZYMRHcjwsoc0jw=";

/** A new temporary folder. */
const folder = () => mkdtempSync(join(tmpdir(), "ai-fund-"));

test("a token and key made by Python are read", () => {
  assert.equal(decryptToken(PYTHON_KEY, Buffer.from(PYTHON_TOKEN)), "s3cret-èé-value");
  assert.equal(decryptToken(`${PYTHON_KEY}\n`, Buffer.from(PYTHON_TOKEN)), "s3cret-èé-value");
});

test("a round trip uses the Fernet format", () => {
  const token = encryptToken(PYTHON_KEY, "value").toString("ascii");
  assert.match(token, /^gAAAAA[A-Za-z0-9_-]+=*$/);
  assert.equal(token.length % 4, 0);
  assert.equal(decryptToken(PYTHON_KEY, Buffer.from(token)), "value");
});

test("a changed token, a wrong key and a bad key are refused", () => {
  const changed = Buffer.from(PYTHON_TOKEN);
  changed[40] = changed[40] === 65 ? 66 : 65;
  assert.throws(() => decryptToken(PYTHON_KEY, changed), /cannot be decrypted/);
  assert.throws(() => decryptToken(Buffer.alloc(32, 1).toString("base64url"), Buffer.from(PYTHON_TOKEN)), /cannot be decrypted/);
  assert.throws(() => decryptToken(PYTHON_KEY, Buffer.from("gAAA")), /cannot be decrypted/);
  assert.throws(() => decryptToken("", Buffer.from(PYTHON_TOKEN)), /master key/);
});

test("the master key is created private once and never overwritten", () => {
  const dir = join(folder(), "data");
  const key = loadOrCreateMasterKey(dir);
  assert.equal(statSync(masterKeyPath(dir)).mode & 0o777, 0o600);
  assert.equal(loadOrCreateMasterKey(dir), key);
  assert.equal(decryptSecret(encryptSecret("x", dir), dir), "x");

  writeFileSync(masterKeyPath(dir), "broken");
  assert.throws(() => encryptSecret("x", dir), /master key/);
  chmodSync(masterKeyPath(dir), 0o000);
  if (process.getuid?.() !== 0) assert.throws(() => loadOrCreateMasterKey(dir), /EACCES/);
  chmodSync(masterKeyPath(dir), 0o600);
  assert.equal(readFileSync(masterKeyPath(dir), "utf8"), "broken");
});

test("only the last four characters are shown", () => {
  assert.equal(last4("abcdef"), "cdef");
  assert.equal(last4("abc"), "****");
  assert.equal(last4(""), null);
  assert.equal(last4(null), null);
});
