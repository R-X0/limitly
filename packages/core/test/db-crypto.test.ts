import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import Database from "better-sqlite3";
import { Store } from "../src/db.js";
import { decryptToken, encryptToken, isEncrypted, parseKey, resolveEncryptionKey } from "../src/tokenCrypto.js";

function tmpDb(): { dir: string; file: string } {
  const dir = mkdtempSync(path.join(tmpdir(), "cu-crypto-"));
  return { dir, file: path.join(dir, "t.db") };
}

function rawTokens(file: string): { access_token: string; refresh_token: string }[] {
  const db = new Database(file, { readonly: true });
  const rows = db.prepare("SELECT access_token, refresh_token FROM accounts").all() as {
    access_token: string;
    refresh_token: string;
  }[];
  db.close();
  return rows;
}

test("encrypt/decrypt round-trip, unique IV per value", () => {
  const key = randomBytes(32);
  const a = encryptToken("sk-ant-oat01-secret", key);
  const b = encryptToken("sk-ant-oat01-secret", key);
  assert.ok(isEncrypted(a));
  assert.notEqual(a, b);
  assert.equal(decryptToken(a, key), "sk-ant-oat01-secret");
});

test("wrong key fails authentication", () => {
  const ct = encryptToken("secret", randomBytes(32));
  assert.throws(() => decryptToken(ct, randomBytes(32)));
});

test("parseKey accepts base64 and hex, rejects wrong length", () => {
  const k = randomBytes(32);
  assert.deepEqual(parseKey(k.toString("base64")), k);
  assert.deepEqual(parseKey(k.toString("hex")), k);
  assert.throws(() => parseKey(randomBytes(16).toString("base64")));
});

test("resolveEncryptionKey requires the env var in production", () => {
  assert.throws(() => resolveEncryptionKey("/nonexistent/x.db", { NODE_ENV: "production" }), /TOKEN_ENCRYPTION_KEY/);
  const k = randomBytes(32).toString("base64");
  assert.equal(resolveEncryptionKey("/nonexistent/x.db", { NODE_ENV: "production", TOKEN_ENCRYPTION_KEY: k }).toString("base64"), k);
});

test("Store writes tokens encrypted and reads them back decrypted", () => {
  const { dir, file } = tmpDb();
  try {
    const key = randomBytes(32);
    const store = new Store(file, { encryptionKey: key });
    const acct = store.createAccount({ access_token: "AT-1", refresh_token: "RT-1", expires_in: 3600 } as any, "me", null);
    assert.equal(acct.access_token, "AT-1");
    assert.equal(store.getAccountByKey(acct.api_key)!.refresh_token, "RT-1");
    assert.equal(store.listAccounts()[0].access_token, "AT-1");
    store.close();
    for (const r of rawTokens(file)) {
      assert.ok(isEncrypted(r.access_token) && isEncrypted(r.refresh_token));
      assert.ok(!r.access_token.includes("AT-1") && !r.refresh_token.includes("RT-1"));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("legacy plaintext rows are migrated to ciphertext on open", () => {
  const { dir, file } = tmpDb();
  try {
    const key = randomBytes(32);
    new Store(file, { encryptionKey: key }).close(); // create schema
    const db = new Database(file);
    db.prepare(
      "INSERT INTO accounts (id, access_token, refresh_token, api_key) VALUES ('legacy', 'PLAIN-AT', 'PLAIN-RT', 'k1')"
    ).run();
    db.close();
    const store = new Store(file, { encryptionKey: key });
    const acct = store.getAccount("legacy")!;
    assert.equal(acct.access_token, "PLAIN-AT");
    assert.equal(acct.refresh_token, "PLAIN-RT");
    store.close();
    const [raw] = rawTokens(file);
    assert.ok(isEncrypted(raw.access_token) && isEncrypted(raw.refresh_token));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rotated tokens from a refresh are persisted encrypted", async () => {
  const { dir, file } = tmpDb();
  try {
    const key = randomBytes(32);
    const store = new Store(file, { encryptionKey: key });
    const acct = store.createAccount({ access_token: "OLD-AT", refresh_token: "OLD-RT", expires_in: 0 } as any, null, null);
    let sentRefresh = "";
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      sentRefresh = JSON.parse(String(init.body)).refresh_token;
      return new Response(JSON.stringify({ access_token: "NEW-AT", refresh_token: "NEW-RT", expires_in: 3600 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    const at = await store.getValidAccessToken(acct, fetchImpl);
    assert.equal(sentRefresh, "OLD-RT"); // decrypted value sent upstream, not ciphertext
    assert.equal(at, "NEW-AT");
    assert.equal(store.getAccount(acct.id)!.refresh_token, "NEW-RT");
    store.close();
    const [raw] = rawTokens(file);
    assert.ok(isEncrypted(raw.refresh_token) && !raw.refresh_token.includes("NEW-RT"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
