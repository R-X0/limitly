/**
 * HTTP-level security tests against the real Express app (ephemeral port,
 * throwaway DB). Covers CLI-key scope, cross-site writes, login CSRF,
 * malformed cookies and multi-account isolation.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { startPostgres, stopPostgres, newDatabaseUrl, userCookie } from "./testdb.js";

const SECRET = "test-secret";
let base = "";
let server: Server;
let mod: typeof import("../src/server.js");
let alice: { id: string; api_key: string };
let bob: { id: string; api_key: string };
/** Signed-in Limitly user: the dashboard API sits behind the login. */
let USER = "";

const sign = (v: string, prefix = "") => `${v}.${createHmac("sha256", SECRET).update(prefix + v).digest("hex")}`;
const session = (id: string) => `cu_session=${sign(id)}; ${USER}`;
const list = (ids: string[]) => `cu_accounts=${sign(ids.join(","), "list:")}`;

before(async () => {
  await startPostgres();
  process.env.DATABASE_URL = await newDatabaseUrl();
  process.env.SESSION_SECRET = SECRET;
  process.env.TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
  mod = await import("../src/server.js");
  const t = { access_token: "AT", refresh_token: "RT", expires_in: 3600 };
  alice = await mod.store.createAccount(t, "alice@x.io", null);
  bob = await mod.store.createAccount(t, "bob@x.io", null);
  USER = await userCookie(mod.store);
  server = mod.app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => {
  server.close();
  await mod.store.close();
  await stopPostgres();
});

test("the CLI key is read-only: it works for statusline and /api/me but not for writes", async () => {
  assert.equal((await fetch(`${base}/api/statusline?key=${alice.api_key}`)).status, 200);
  assert.equal((await fetch(`${base}/api/me`, { headers: { "x-api-key": alice.api_key } })).status, 200);
  const put = await fetch(`${base}/api/settings?key=${alice.api_key}`, {
    method: "PUT",
    headers: { "content-type": "application/json", "x-api-key": alice.api_key },
    body: JSON.stringify({ settings: { delivery: { webhookUrl: "https://evil.example.com/x" } } }),
  });
  assert.equal(put.status, 401);
  assert.equal((await fetch(`${base}/api/account?key=${alice.api_key}`)).status, 401, "the key must not reveal itself");
  assert.equal((await fetch(`${base}/api/account/rotate-key?key=${alice.api_key}`, { method: "POST" })).status, 401);
});

test("cross-site writes are rejected; same-site writes pass", async () => {
  const body = JSON.stringify({ settings: { alerts: { thresholds: [80] } } });
  const headers = { "content-type": "application/json", cookie: session(alice.id) };
  const evil = await fetch(`${base}/api/settings`, { method: "PUT", headers: { ...headers, origin: "https://evil.example.com" }, body });
  assert.equal(evil.status, 403);
  const ok = await fetch(`${base}/api/settings`, { method: "PUT", headers: { ...headers, origin: base }, body });
  assert.equal(ok.status, 200);
});

test("OAuth callback: query params are ignored and the state must match this browser's cookie (login CSRF)", async () => {
  const start = await fetch(`${base}/auth/connect?format=json`);
  const { state } = (await start.json()) as { state: string };
  const cookie = (start.headers.get("set-cookie") ?? "").split(";")[0];
  assert.match(cookie, /^cu_oauth=/);
  // Attacker-style: code + state in the query, no cookie.
  assert.equal((await fetch(`${base}/auth/callback?code=abc&state=${state}`, { method: "POST" })).status, 400);
  // Body without the browser's cookie.
  const noCookie = await fetch(`${base}/auth/callback?format=json`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: "abc", state }),
  });
  assert.equal(noCookie.status, 400);
  // The no-JS fallback form posts urlencoded; with the right cookie it reaches the token
  // exchange. Anthropic is stubbed (no network in tests) to reject the code: 502, not 400.
  const realFetch = globalThis.fetch;
  let exchanged = 0;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).startsWith(base)) return realFetch(url, init);
    exchanged++;
    return new Response("invalid_grant", { status: 400 });
  }) as typeof fetch;
  try {
    const form = await realFetch(`${base}/auth/callback`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie },
      body: new URLSearchParams({ code: "fake-code", state }).toString(),
    });
    assert.equal(form.status, 502);
    assert.equal(exchanged, 1, "the form's code reached the token exchange exactly once");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("malformed cookies never cause a 500", async () => {
  for (const c of ["cu_accounts=%E0%A4%A", "cu_session=é.é", "cu_accounts=é,é.é"]) {
    const r = await fetch(`${base}/api/accounts`, { headers: { cookie: `${c}; ${USER}` } });
    assert.equal(r.status, 200, c);
  }
});

test("accounts are only listed and switchable within this browser's signed list", async () => {
  const mine = await fetch(`${base}/api/accounts`, { headers: { cookie: `${session(alice.id)}; ${list([alice.id])}` } });
  const names = ((await mine.json()) as { accounts: { display_name: string }[] }).accounts.map((a) => a.display_name);
  assert.deepEqual(names, ["alice@x.io"]);
  const sw = await fetch(`${base}/api/switch`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: `${session(alice.id)}; ${list([alice.id])}` },
    body: JSON.stringify({ account_id: bob.id }),
  });
  assert.equal(sw.status, 404);
  const both = await fetch(`${base}/api/switch`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: `${session(alice.id)}; ${list([alice.id, bob.id])}` },
    body: JSON.stringify({ account_id: bob.id }),
  });
  assert.equal(both.status, 200);
});

test("GET /api/drain needs the browser session and only returns this account's drain events", async () => {
  await mod.store.addDrainEvent(alice.id, {
    kind: "fast_burn", scope: "5h", detectedAt: "2026-12-02T10:18:00.000Z",
    fromPct: 30, toPct: 42, minutes: 18, note: "5-hour usage jumped from 30% to 42% in 18 min",
  });
  assert.equal((await fetch(`${base}/api/drain`)).status, 401);
  assert.equal((await fetch(`${base}/api/drain?key=${alice.api_key}`)).status, 401, "the CLI key is not a dashboard session");
  const mine = await (await fetch(`${base}/api/drain`, { headers: { cookie: session(alice.id) } })).json();
  assert.equal(mine.accountId, alice.id);
  assert.deepEqual(mine.events.map((e: any) => [e.kind, e.scope, e.fromPct, e.toPct, e.minutes]), [["fast_burn", "5h", 30, 42, 18]]);
  const theirs = await (await fetch(`${base}/api/drain`, { headers: { cookie: session(bob.id) } })).json();
  assert.deepEqual(theirs.events, []);
});
