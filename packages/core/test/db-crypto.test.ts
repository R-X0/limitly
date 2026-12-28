import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { Store } from "../src/db.js";
import { decryptToken, encryptToken, isEncrypted, parseKey, resolveEncryptionKey } from "../src/tokenCrypto.js";
import { newDatabaseUrl, sql, startPostgres, stopPostgres } from "./testdb.js";

const KEY = randomBytes(32);

async function rawTokens(url: string): Promise<{ access_token: string; refresh_token: string }[]> {
  return sql<{ access_token: string; refresh_token: string }>(url, "SELECT access_token, refresh_token FROM accounts");
}

before(() => startPostgres());
after(() => stopPostgres());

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

test("Store writes tokens encrypted and reads them back decrypted", async () => {
  const url = await newDatabaseUrl();
  const store = new Store("t.db", { encryptionKey: KEY, connectionString: url });
  try {
    const acct = await store.createAccount({ access_token: "AT-1", refresh_token: "RT-1", expires_in: 3600 } as any, "me", null);
    assert.equal(acct.access_token, "AT-1");
    assert.equal((await store.getAccountByKey(acct.api_key))!.refresh_token, "RT-1");
    assert.equal((await store.listAccounts())[0].access_token, "AT-1");
  } finally {
    await store.close();
  }
  for (const r of await rawTokens(url)) {
    assert.ok(isEncrypted(r.access_token) && isEncrypted(r.refresh_token));
    assert.ok(!r.access_token.includes("AT-1") && !r.refresh_token.includes("RT-1"));
  }
});

test("legacy plaintext rows are migrated to ciphertext on open", async () => {
  const url = await newDatabaseUrl();
  const boot = new Store("t.db", { encryptionKey: KEY, connectionString: url });
  await boot.close(); // create schema
  await sql(
    url,
    "INSERT INTO accounts (id, access_token, refresh_token, api_key, created_at) VALUES ('legacy', 'PLAIN-AT', 'PLAIN-RT', 'k1', $1)",
    [new Date().toISOString()]
  );
  const store = new Store("t.db", { encryptionKey: KEY, connectionString: url });
  try {
    const acct = (await store.getAccount("legacy"))!;
    assert.equal(acct.access_token, "PLAIN-AT");
    assert.equal(acct.refresh_token, "PLAIN-RT");
  } finally {
    await store.close();
  }
  const [raw] = await rawTokens(url);
  assert.ok(isEncrypted(raw.access_token) && isEncrypted(raw.refresh_token));
});

test("rotated tokens from a refresh are persisted encrypted", async () => {
  const url = await newDatabaseUrl();
  const store = new Store("t.db", { encryptionKey: KEY, connectionString: url });
  try {
    const acct = await store.createAccount({ access_token: "OLD-AT", refresh_token: "OLD-RT", expires_in: 0 } as any, null, null);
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
    assert.equal((await store.getAccount(acct.id))!.refresh_token, "NEW-RT");
  } finally {
    await store.close();
  }
  const [raw] = await rawTokens(url);
  assert.ok(isEncrypted(raw.refresh_token) && !raw.refresh_token.includes("NEW-RT"));
});
