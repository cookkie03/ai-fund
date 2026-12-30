/** The per-installation master key and the encryption of stored secrets, in the Fernet token format. */
import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const VERSION = 0x80;
const HEADER = 25; // version (1), time (8), IV (16)
const MAC = 32;

/** Where the master key of a data directory lives. */
export function masterKeyPath(dataDir: string): string {
  return join(dataDir, "master.key");
}

/** The master key, generated at first use. An existing or unreadable file is never overwritten. */
export function loadOrCreateMasterKey(dataDir: string): string {
  const path = masterKeyPath(dataDir);
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const key = base64Url(randomBytes(32));
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, key, { flag: "wx", mode: 0o600 });
  chmodSync(path, 0o600);
  return key;
}

/** Encrypts `value` with the key written in a `master.key` file. */
export function encryptToken(keyText: string, value: string): Buffer {
  const { signing, encryption } = splitKey(keyText);
  const iv = randomBytes(16);
  const header = Buffer.alloc(HEADER);
  header[0] = VERSION;
  header.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 1000)), 1);
  iv.copy(header, 9);
  const cipher = createCipheriv("aes-128-cbc", encryption, iv);
  const signed = Buffer.concat([header, cipher.update(value, "utf8"), cipher.final()]);
  const mac = createHmac("sha256", signing).update(signed).digest();
  return Buffer.from(base64Url(Buffer.concat([signed, mac])), "ascii");
}

/** Opens a token; a wrong key or a changed token is an error. */
export function decryptToken(keyText: string, token: Uint8Array): string {
  const { signing, encryption } = splitKey(keyText);
  const data = Buffer.from(Buffer.from(token).toString("ascii"), "base64url");
  /** The error for a secret that cannot be decrypted. */
  const bad = () => new Error("The secret cannot be decrypted with this key");
  if (data.length < HEADER + 16 + MAC || data[0] !== VERSION) throw bad();
  const signed = data.subarray(0, -MAC);
  const mac = createHmac("sha256", signing).update(signed).digest();
  if (!timingSafeEqual(mac, data.subarray(-MAC))) throw bad(); // checked before anything is decrypted
  const decipher = createDecipheriv("aes-128-cbc", encryption, signed.subarray(9, HEADER));
  return Buffer.concat([decipher.update(signed.subarray(HEADER)), decipher.final()]).toString("utf8");
}

/** Encrypts a secret with the master key of `dataDir`. */
export function encryptSecret(value: string, dataDir: string): Buffer {
  return encryptToken(loadOrCreateMasterKey(dataDir), value);
}

/** Decrypts a stored secret with the master key of `dataDir`. */
export function decryptSecret(token: Uint8Array, dataDir: string): string {
  return decryptToken(loadOrCreateMasterKey(dataDir), token);
}

/** The only part of a secret that may be shown. */
export function last4(value: string | null | undefined): string | null {
  if (!value) return null;
  const characters = Array.from(value);
  return characters.length >= 4 ? characters.slice(-4).join("") : "****";
}

/** Splits the master key into the signing and encryption halves; throws when it is not 32 bytes. */
function splitKey(keyText: string): { signing: Buffer; encryption: Buffer } {
  const key = Buffer.from(keyText.trim(), "base64url");
  if (key.length !== 32) throw new Error("The master key is not 32 url-safe base64 bytes");
  return { signing: key.subarray(0, 16), encryption: key.subarray(16) };
}

/** URL-safe base64 with padding, as Fernet writes it. */
function base64Url(data: Buffer): string {
  return data.toString("base64").replaceAll("+", "-").replaceAll("/", "_");
}
