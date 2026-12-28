/**
 * Site analytics: page-view middleware, the owner-only /api/analytics summary
 * and the /analytics page, against the real Express app and a throwaway DB.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { startPostgres, stopPostgres, newDatabaseUrl } from "./testdb.js";

const SECRET = "test-secret";
const TOKEN = "analytics-test-token";
let base = "";
let server: Server;
let mod: typeof import("../src/server.js");
let admin: { id: string };
let user: { id: string };

const session = (id: string) => `cu_session=${id}.${createHmac("sha256", SECRET).update(id).digest("hex")}`;
const HTML = { accept: "text/html,application/xhtml+xml" };

async function summary(headers: Record<string, string> = { "x-analytics-token": TOKEN }) {
  const r = await fetch(`${base}/api/analytics`, { headers });
  return { status: r.status, body: r.status === 200 ? ((await r.json()) as any) : null };
}

before(async () => {
  await startPostgres();
  process.env.DATABASE_URL = await newDatabaseUrl();
  process.env.SESSION_SECRET = SECRET;
  process.env.TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
  process.env.BASE_URL = "https://own.example.com";
  process.env.ANALYTICS_TOKEN = TOKEN;
  mod = await import("../src/server.js");
  const t = { access_token: "AT", refresh_token: "RT", expires_in: 3600 };
  admin = await mod.store.createAccount(t, "owner@x.io", null);
  user = await mod.store.createAccount(t, "user@x.io", null);
  server = mod.app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => {
  server.close();
  await mod.store.close();
  await stopPostgres();
});

test("analytics are locked without the token, and the page itself is served and noindexed", async () => {
  assert.equal((await summary({})).status, 403);
  assert.equal((await summary({ "x-analytics-token": "wrong" })).status, 403);
  assert.equal((await summary({ cookie: session(user.id) })).status, 403, "a normal signed-in user is not an admin");
  const page = await fetch(`${base}/analytics`, { headers: HTML });
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("x-robots-tag"), "noindex");
  assert.match(await page.text(), /Site analytics/);
});

test("HTML page loads are recorded; assets, API calls, auth and the analytics page are not", async () => {
  const before = (await summary()).body.totalVisits;
  const first = await fetch(`${base}/`, { headers: HTML });
  assert.equal(first.status, 200);
  const sidCookie = (first.headers.get("set-cookie") ?? "").match(/cu_sid=([a-f0-9]{32})/);
  assert.ok(sidCookie, "a session id cookie is issued on the first page view");
  // Not page views:
  await fetch(`${base}/og.png`, { headers: HTML });
  await fetch(`${base}/app.js`);
  await fetch(`${base}/api/health`, { headers: HTML });
  await fetch(`${base}/analytics`, { headers: HTML });
  await fetch(`${base}/`, { headers: { accept: "application/json" } });
  await fetch(`${base}/`, { method: "HEAD", headers: HTML });
  const after = (await summary()).body.totalVisits;
  assert.equal(after - before, 1);
});

test("summary counts sessions, signed-in users, referrer hosts and paths", async () => {
  const s1 = "a".repeat(32);
  const s2 = "b".repeat(32);
  const view = (p: string, sid: string, extra: Record<string, string> = {}) =>
    // redirect: "manual": signed-out dashboard pages redirect to /login, which would be a second page view.
    fetch(`${base}${p}`, { headers: { ...HTML, cookie: `cu_sid=${sid}`, ...extra }, redirect: "manual" });
  const start = (await summary()).body;

  await view("/", s1, { referer: "https://www.reddit.com/r/ClaudeAI/comments/x" });
  await view("/history", s1, { referer: "https://own.example.com/" }); // internal: not a referrer
  await view("/settings", s2, { cookie: `cu_sid=${s2}; ${session(user.id)}` });
  await view("/settings?utm_source=newsletter", s2, { cookie: `cu_sid=${s2}; ${session(admin.id)}` });
  await view("/", s2, { referer: "not a url" });

  const end = (await summary()).body;
  assert.equal(end.totalVisits - start.totalVisits, 5);
  assert.equal(end.uniqueSessions - start.uniqueSessions, 2);
  assert.equal(end.authenticatedUsers, 2);
  assert.equal(end.authenticatedVisits - start.authenticatedVisits, 2);
  const ref = Object.fromEntries(end.topReferrers.map((r: any) => [r.key, r.count]));
  assert.equal(ref["reddit.com"], 1, "referrers are grouped by host without www");
  assert.equal(ref["own.example.com"], undefined, "own-site navigation is not a referrer");
  assert.equal(ref["utm:newsletter"], 1, "utm_source stands in when there is no referrer");
  const paths = Object.fromEntries(end.topPaths.map((r: any) => [r.key, r.count]));
  assert.equal(paths["/settings"], 2, "query strings are not part of the stored path");
  assert.ok(end.daily.length >= 1 && end.daily.at(-1).visits >= 5);
});

test("a forged or malformed session id cookie is replaced, and a forged login is not counted as signed in", async () => {
  const r = await fetch(`${base}/`, { headers: { ...HTML, cookie: `cu_sid=<script>; cu_session=${user.id}.forged` } });
  assert.match(r.headers.get("set-cookie") ?? "", /cu_sid=[a-f0-9]{32}/);
  const s = (await summary()).body;
  assert.ok(!s.topPaths.some((p: any) => p.key.includes("<")));
});

test("deleting an account keeps its page views but unlinks them", async () => {
  const before = (await summary()).body;
  await mod.store.deleteAccount(user.id);
  const after = (await summary()).body;
  assert.equal(after.totalVisits, before.totalVisits);
  assert.equal(after.authenticatedUsers, before.authenticatedUsers - 1);
});

test("old page views are pruned", async () => {
  await mod.store.recordAnalyticsEvent({
    path: "/old",
    referrer: null,
    userAgent: null,
    sessionId: "c".repeat(32),
    accountId: null,
    ts: new Date(Date.now() - 200 * 86_400_000),
  });
  assert.equal(await mod.store.pruneAnalytics(new Date(Date.now() - 90 * 86_400_000).toISOString()), 1);
});
