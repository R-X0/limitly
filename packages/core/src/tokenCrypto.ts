/**
 * At-rest encryption for OAuth tokens stored in SQLite.
 *
 * AES-256-GCM with a random 12-byte IV per value. Stored format:
 *   enc:v1:<iv b64>:<auth tag b64>:<ciphertext b64>
 * Values without the prefix are legacy plaintext and are migrated on Store open.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const PREFIX = "enc:v1:";

export function isEncrypted(value: string): boolean {
  return value.startsWith(PREFIX);
}

export function encryptToken(plain: string, key: Buffer): string {
  assertKey(key);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${PREFIX}${iv.toString("base64")}:${tag.toString("base64")}:${ct.toString("base64")}`;
}

export function decryptToken(stored: string, key: Buffer): string {
  if (!isEncrypted(stored)) return stored; // legacy plaintext (migrated on open)
  assertKey(key);
  const [ivB64, tagB64, ctB64] = stored.slice(PREFIX.length).split(":");
  if (!ivB64 || !tagB64 || ctB64 === undefined) throw new Error("malformed encrypted token");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(ivB64, "base64"));
  decipher.setAuthTag(Buffer.from(tagB64, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(ctB64, "base64")), decipher.final()]).toString("utf8");
}

function assertKey(key: Buffer): void {
  if (key.length !== 32) throw new Error("token encryption key must be 32 bytes");
}

/** Parse a 32-byte key given as base64 or 64-char hex. */
export function parseKey(raw: string): Buffer {
  const s = raw.trim();
  const key = /^[0-9a-fA-F]{64}$/.test(s) ? Buffer.from(s, "hex") : Buffer.from(s, "base64");
  assertKey(key);
  return key;
}

/**
 * Resolve the encryption key:
 * - TOKEN_ENCRYPTION_KEY (base64 or hex, 32 bytes) when set. Required in production.
 * - Otherwise (dev only) a key file next to the database, created on first use.
 */
export function resolveEncryptionKey(
  dbPath: string,
  env: NodeJS.ProcessEnv = process.env
): Buffer {
  if (env.TOKEN_ENCRYPTION_KEY) return parseKey(env.TOKEN_ENCRYPTION_KEY);
  if (env.NODE_ENV === "production") {
    throw new Error(
      "TOKEN_ENCRYPTION_KEY is required in production (32 bytes, base64 or hex). " +
        "Generate one with: node -e \"console.log(require('crypto').randomBytes(32).toString('base64'))\""
    );
  }
  const keyPath = `${dbPath}.key`;
  if (existsSync(keyPath)) return parseKey(readFileSync(keyPath, "utf8"));
  const key = randomBytes(32);
  writeFileSync(keyPath, key.toString("base64"), { mode: 0o600 });
  console.warn(`[claude-usage] TOKEN_ENCRYPTION_KEY not set; using dev key file ${keyPath}`);
  return key;
}
