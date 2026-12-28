/**
 * Email + password sign-in: signup/login/logout/me, the auth wall in front of
 * the dashboard API and pages, and linking Claude accounts to the user.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { hashPassword, verifyPassword } from "@claude-usage/core";
import { startPostgres, stopPostgres, newDatabaseUrl, sql } from "./testdb.js";

const SECRET = "auth-test-secret";
let base = "";
let dbUrl = "";
let server: Server;
let mod: typeof import("../src/server.js");

const sign = (v: string, prefix = "") => `${v}.${createHmac("sha256", SECRET).update(prefix + v).digest("hex")}`;
const cookiesOf = (r: Response) => r.headers.getSetCookie();
const pairs = (r: Response) => cookiesOf(r).map((c) => c.split(";")[0]);
const userPair = (r: Response) => pairs(r).find((c) => c.startsWith("lm_user="))!;
const post = (p: string, body: unknown, cookie = "") =>
  fetch(`${base}${p}`, { method: "POST", headers: { "content-type": "application/json", cookie }, body: JSON.stringify(body) });

before(async () => {
  await startPostgres();
  dbUrl = await newDatabaseUrl();
  process.env.DATABASE_URL = dbUrl;
  process.env.SESSION_SECRET = SECRET;
  process.env.TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
  mod = await import("../src/server.js");
  server = mod.app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => {
  server.close();
  await mod.store.close();
  await stopPostgres();
});

test("passwords are hashed with scrypt and verified", async () => {
  const h = await hashPassword("correct horse");
  assert.match(h, /^scrypt\$16384\$8\$1\$/);
  assert.equal(await verifyPassword("correct horse", h), true);
  assert.equal(await verifyPassword("wrong horse", h), false);
  assert.equal(await verifyPassword("x", "garbage"), false);
});

test("signup validates input, creates the user, and signs the browser in", async () => {
  assert.equal((await post("/api/auth/signup", { email: "not-an-email", password: "longenough" })).status, 400);
  assert.equal((await post("/api/auth/signup", { email: "a@b.io", password: "short" })).status, 400);

  const r = await post("/api/auth/signup", { email: "  Ann@Example.COM ", password: "hunter2hunter2" });
  assert.equal(r.status, 201);
  const body = (await r.json()) as any;
  assert.equal(body.user.email, "ann@example.com", "emails are trimmed and lower-cased");
  const set = cookiesOf(r).find((c) => c.startsWith("lm_user="))!;
  assert.match(set, /HttpOnly/);
  assert.match(set, /SameSite=Lax/);
  assert.match(set, /Max-Age=2592000/, "30-day session");

  const me = await fetch(`${base}/api/auth/me`, { headers: { cookie: userPair(r) } });
  assert.equal(me.status, 200);
  assert.equal(((await me.json()) as any).user.email, "ann@example.com");

  const [row] = await sql<{ password_hash: string }>(dbUrl, "SELECT password_hash FROM users WHERE email = $1", ["ann@example.com"]);
  assert.ok(!row.password_hash.includes("hunter2"), "no plaintext password stored");
  const dup = await post("/api/auth/signup", { email: "ann@example.com", password: "anotherpass" });
  assert.equal(dup.status, 409);
});

test("login checks the password; logout ends the session", async () => {
  await post("/api/auth/signup", { email: "bo@example.com", password: "bo-password-1" });
  assert.equal((await post("/api/auth/login", { email: "bo@example.com", password: "nope-nope-nope" })).status, 401);
  assert.equal((await post("/api/auth/login", { email: "nobody@example.com", password: "whatever-123" })).status, 401);
  const r = await post("/api/auth/login", { email: "BO@example.com", password: "bo-password-1" });
  assert.equal(r.status, 200);
  const cookie = userPair(r);
  assert.equal((await fetch(`${base}/api/auth/me`, { headers: { cookie } })).status, 200);
  const out = await post("/api/auth/logout", {}, cookie);
  assert.equal(out.status, 200);
  assert.ok(cookiesOf(out).some((c) => c.startsWith("lm_user=;") && c.includes("Max-Age=0")));
  assert.equal((await fetch(`${base}/api/auth/me`, { headers: { cookie } })).status, 401, "the old token is revoked server-side");
});

test("the dashboard API needs a login or a guest session; public endpoints stay open", async () => {
  for (const p of ["/api/me", "/api/dashboard", "/api/settings", "/api/history", "/api/drain", "/api/accounts"]) {
    const r = await fetch(`${base}${p}`);
    assert.equal(r.status, 401, p);
    assert.equal(((await r.json()) as any).code, "auth_required", p);
  }
  const acct = await mod.store.createAccount({ access_token: "AT", refresh_token: "RT", expires_in: 3600 }, null, null);
  assert.equal((await fetch(`${base}/api/health`)).status, 200);
  assert.equal((await fetch(`${base}/api/statusline?key=${acct.api_key}`)).status, 200);
  assert.equal((await fetch(`${base}/api/me`, { headers: { "x-api-key": acct.api_key } })).status, 200, "CLI key still reads /api/me");
  assert.equal((await fetch(`${base}/api/analytics`)).status, 403, "owner-token endpoints keep their own check");
  assert.equal((await fetch(`${base}/api/ingest`, { method: "POST" })).status, 401, "ingest keeps its own key check");
  assert.equal((await fetch(`${base}/auth/connect?format=json`)).status, 200, "the OAuth connect flow is unchanged");
  const forged = `cu_session=${acct.id}.${"0".repeat(64)}`;
  assert.equal((await fetch(`${base}/api/me`, { headers: { cookie: forged } })).status, 401, "an unsigned account cookie is not a guest session");

  const login = await post("/api/auth/signup", { email: "cy@example.com", password: "cy-password-1" });
  const cookie = `${userPair(login)}; cu_session=${sign(acct.id)}`;
  assert.equal((await fetch(`${base}/api/settings`, { headers: { cookie } })).status, 200);
});

test("guest path: the Claude-account cookie alone opens the dashboard until the account is saved", async () => {
  const html = { accept: "text/html" };
  const guest = await mod.store.createAccount({ access_token: "AT", refresh_token: "RT", expires_in: 3600 }, "guest-claude", null);
  const browser = `cu_session=${sign(guest.id)}; cu_accounts=${sign(guest.id, "list:")}`;

  for (const p of ["/api/me", "/api/dashboard", "/api/settings", "/api/history", "/api/drain", "/api/accounts"]) {
    assert.equal((await fetch(`${base}${p}`, { headers: { cookie: browser } })).status, 200, p);
  }
  const me = (await (await fetch(`${base}/api/me`, { headers: { cookie: browser } })).json()) as any;
  assert.equal(me.accountId, guest.id);
  for (const p of ["/dashboard", "/settings", "/history"]) {
    assert.equal((await fetch(`${base}${p}`, { headers: { ...html, cookie: browser }, redirect: "manual" })).status, 200, p);
  }
  const who = await fetch(`${base}/api/auth/me`, { headers: { cookie: browser } });
  assert.equal(who.status, 401, "a guest is not a signed-in user");
  assert.equal(((await who.json()) as any).guest, true);
  assert.equal(((await (await fetch(`${base}/api/auth/me`)).json()) as any).guest, false);
  assert.equal((await fetch(`${base}/signup`, { headers: { ...html, cookie: browser }, redirect: "manual" })).status, 200, "guests can open signup to save");

  // Saving the account (signup) claims the guest account for the new user.
  const saved = await post("/api/auth/signup", { email: "gus@example.com", password: "gus-password-1" }, browser);
  assert.equal(saved.status, 201);
  assert.equal((await mod.store.getAccount(guest.id))!.user_email, "gus@example.com");
  const signedIn = pairs(saved).join("; ");
  assert.equal(((await (await fetch(`${base}/api/me`, { headers: { cookie: signedIn } })).json()) as any).accountId, guest.id);

  // From then on the bare account cookie is not enough: the owner's login is required.
  const r = await fetch(`${base}/api/me`, { headers: { cookie: browser } });
  assert.equal(r.status, 401);
  assert.equal(((await r.json()) as any).code, "auth_required");
  const page = await fetch(`${base}/dashboard`, { headers: { ...html, cookie: browser }, redirect: "manual" });
  assert.equal(page.status, 302);
  assert.equal(page.headers.get("location"), "/login");
});

test("a guest never sees saved accounts that linger in the browser's account list", async () => {
  const t = { access_token: "AT", refresh_token: "RT", expires_in: 3600 };
  const owned = await mod.store.createAccount(t, "owned-claude", null);
  await mod.store.claimAccountsForUser("owner@example.com", [owned.id]);
  const guest = await mod.store.createAccount(t, "guest-claude-2", null);
  const browser = `cu_session=${sign(guest.id)}; cu_accounts=${sign([owned.id, guest.id].join(","), "list:")}`;
  const listed = (await (await fetch(`${base}/api/accounts`, { headers: { cookie: browser } })).json()) as any;
  assert.deepEqual(listed.accounts.map((a: any) => a.id), [guest.id]);
  const sw = await post("/api/switch", { account_id: owned.id }, browser);
  assert.equal(sw.status, 404, "a guest cannot switch into a saved account");
});

test("dashboard pages redirect to /login when signed out; sign-in pages redirect to /dashboard when signed in", async () => {
  const html = { accept: "text/html" };
  for (const p of ["/dashboard", "/settings", "/history"]) {
    const r = await fetch(`${base}${p}`, { headers: html, redirect: "manual" });
    assert.equal(r.status, 302, p);
    assert.equal(r.headers.get("location"), "/login");
  }
  assert.equal((await fetch(`${base}/`, { headers: html, redirect: "manual" })).status, 200, "landing stays public");
  assert.equal((await fetch(`${base}/login`, { headers: html, redirect: "manual" })).status, 200);
  assert.equal((await fetch(`${base}/signup`, { headers: html, redirect: "manual" })).status, 200);

  const login = await post("/api/auth/signup", { email: "di@example.com", password: "di-password-1" });
  const cookie = userPair(login);
  assert.equal((await fetch(`${base}/dashboard`, { headers: { ...html, cookie }, redirect: "manual" })).status, 200);
  const bounce = await fetch(`${base}/login`, { headers: { ...html, cookie }, redirect: "manual" });
  assert.equal(bounce.status, 302);
  assert.equal(bounce.headers.get("location"), "/dashboard");
});

test("Claude accounts are linked to the user by email and never shown to another user", async () => {
  const t = { access_token: "AT", refresh_token: "RT", expires_in: 3600 };
  // An account connected in this browser before signing up gets claimed on signup.
  const old = await mod.store.createAccount(t, "eve-claude", null);
  const browser = `cu_session=${sign(old.id)}; cu_accounts=${sign(old.id, "list:")}`;
  const eve = await post("/api/auth/signup", { email: "eve@example.com", password: "eve-password-1" }, browser);
  assert.equal(eve.status, 201);
  assert.equal((await mod.store.getAccount(old.id))!.user_email, "eve@example.com");

  // A local account created while signed in is recorded for that user.
  const eveCookie = [userPair(eve), ...pairs(eve).filter((c) => !c.startsWith("lm_user="))].join("; ");
  const local = await post("/api/local/accounts", {}, eveCookie);
  assert.equal(local.status, 201);
  const localId = ((await local.json()) as any).account_id;
  assert.equal((await mod.store.getAccount(localId))!.user_email, "eve@example.com");

  // Logging in on a fresh browser restores the user's own accounts.
  const again = await post("/api/auth/login", { email: "eve@example.com", password: "eve-password-1" });
  const fresh = pairs(again).join("; ");
  const listed = (await (await fetch(`${base}/api/accounts`, { headers: { cookie: fresh } })).json()) as any;
  assert.deepEqual(listed.accounts.map((a: any) => a.id).sort(), [old.id, localId].sort());

  // Another user holding Eve's account cookies cannot use them, and logging in drops them.
  const mal = await post("/api/auth/signup", { email: "mal@example.com", password: "mal-password-1" });
  const stolen = `${userPair(mal)}; cu_session=${sign(old.id)}; cu_accounts=${sign(old.id, "list:")}`;
  assert.equal((await fetch(`${base}/api/me`, { headers: { cookie: stolen } })).status, 401);
  assert.equal((await fetch(`${base}/api/settings`, { headers: { cookie: stolen } })).status, 401);
  assert.deepEqual(((await (await fetch(`${base}/api/accounts`, { headers: { cookie: stolen } })).json()) as any).accounts, []);
  const malLogin = await post("/api/auth/login", { email: "mal@example.com", password: "mal-password-1" }, stolen);
  assert.ok(cookiesOf(malLogin).some((c) => c.startsWith("cu_session=;")), "the other user's account cookie is cleared");
  assert.equal((await mod.store.getAccount(old.id))!.user_email, "eve@example.com", "ownership is never taken over");
});
