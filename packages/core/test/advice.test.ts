import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { seatAdvice, modelCategory } from "../src/advice.js";
import { Store } from "../src/db.js";
import type { UsageSnapshot } from "../src/types.js";
import { DEFAULT_SETTINGS } from "../src/settings.js";
import { newDatabaseUrl, sql, startPostgres, stopPostgres } from "./testdb.js";

before(() => startPostgres());
after(() => stopPostgres());

async function withStore(fn: (store: Store, url: string) => Promise<void>): Promise<void> {
  const url = await newDatabaseUrl();
  const store = new Store("t.db", { encryptionKey: randomBytes(32), connectionString: url });
  try {
    await fn(store, url);
  } finally {
    await store.close();
  }
}

function snap(partial: Partial<UsageSnapshot>): UsageSnapshot {
  return {
    fiveHour: null,
    recentWindows: [],
    weekly: { used: 0, limit: null, pct: null, resetsAt: null, minutesToReset: null },
    resetGrants: null,
    extraUsage: null,
    useItOrLoseIt: false,
    burnRateEta: null,
    fetchedAt: new Date().toISOString(),
    ...partial,
  };
}
const codes = (a: { code: string }[]) => a.map((x) => x.code);

test("modelCategory buckets the Claude families", () => {
  assert.equal(modelCategory("claude-haiku-4-5"), "light tasks");
  assert.equal(modelCategory("claude-opus-5-5"), "deep reasoning");
  assert.equal(modelCategory("claude-sonnet-4-6"), "coding & general");
  assert.equal(modelCategory("claude-fable-5-1"), "long-context");
  assert.equal(modelCategory("something-else"), "other");
});

test("no snapshot → no-data", () => {
  assert.deepEqual(codes(seatAdvice({ snapshot: null })), ["no-data"]);
});

test("idle seat detected: empty window + light week", () => {
  const s = snap({
    fiveHour: { startedAt: new Date().toISOString(), used: 0, limit: 100, pct: 0, resetsAt: new Date().toISOString(), minutesToReset: 100, perModel: [] },
    weekly: { used: 10, limit: 100, pct: 0.1, resetsAt: null, minutesToReset: null },
  });
  assert.ok(codes(seatAdvice({ snapshot: s })).includes("idle"));
});

test("weekly cap + full window + auth error all surface", () => {
  const s = snap({
    fiveHour: { startedAt: new Date().toISOString(), used: 95, limit: 100, pct: 0.95, resetsAt: new Date().toISOString(), minutesToReset: 100, perModel: [] },
    weekly: { used: 90, limit: 100, pct: 0.9, resetsAt: null, minutesToReset: null },
  });
  const a = codes(seatAdvice({ snapshot: s, lastErrorKind: "auth" }));
  assert.ok(a.includes("weekly-cap") && a.includes("window-full") && a.includes("auth"));
});

test("burn-rate ETA within 2h → burning-fast", () => {
  const s = snap({ burnRateEta: new Date(Date.now() + 3600_000).toISOString() });
  assert.ok(codes(seatAdvice({ snapshot: s })).includes("burning-fast"));
});

test("createAccount defaults missing expires_in to ~8h (never NULL)", async () => {
  await withStore(async (store) => {
    const acc = await store.createAccount({ access_token: "a", refresh_token: "r" }, null, null);
    assert.ok(acc.access_token_expires_at);
    const hours = (Date.parse(acc.access_token_expires_at!) - Date.now()) / 3600_000;
    assert.ok(hours > 7.9 && hours <= 8.01, `expected ~8h, got ${hours}`);
  });
});

test("swapTokens keeps an 8h default expiry too", async () => {
  await withStore(async (store) => {
    const acc = await store.createAccount({ access_token: "a", refresh_token: "r" }, null, null);
    await store.forceRefreshToken(acc, async () => new Response(JSON.stringify({ access_token: "a2", refresh_token: "r2" }), { status: 200 }));
    const after = (await store.getAccount(acc.id))!;
    assert.equal(after.access_token, "a2");
    assert.ok(after.access_token_expires_at);
  });
});

test("tokens refresh within 5 minutes of expiry or when the expiry is unknown, not before", async () => {
  await withStore(async (store, url) => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls++;
      return new Response(JSON.stringify({ access_token: `n${calls}`, refresh_token: `m${calls}` }), { status: 200 });
    }) as unknown as typeof fetch;
    const fine = await store.createAccount({ access_token: "a", refresh_token: "r", expires_in: 600 }, null, null);
    assert.equal(await store.getValidAccessToken(fine, fetchImpl), "a");
    const near = await store.createAccount({ access_token: "a", refresh_token: "r", expires_in: 240 }, null, null);
    assert.equal(await store.getValidAccessToken(near, fetchImpl), "n1");
    await sql(url, "UPDATE accounts SET access_token_expires_at = NULL WHERE id = $1", [fine.id]);
    assert.equal(await store.getValidAccessToken(fine, fetchImpl), "n2");
    assert.equal(calls, 2);
  });
});

test("snapshot pruning drops rows older than 35 days, unless the account saved its own retention", async () => {
  await withStore(async (store, url) => {
    const count = async (id: string) =>
      Number((await sql<{ n: string }>(url, "SELECT COUNT(*) AS n FROM usage_snapshots WHERE account_id = $1", [id]))[0].n);
    const old = snap({ fetchedAt: new Date(Date.now() - 40 * 86400_000).toISOString() });
    const acc = await store.createAccount({ access_token: "a", refresh_token: "r" }, null, null);
    await store.saveSnapshot(acc.id, old);
    await store.saveSnapshot(acc.id, snap({}));
    assert.ok(await store.latestSnapshot(acc.id));
    assert.equal(await count(acc.id), 1);

    const keeper = await store.createAccount({ access_token: "a", refresh_token: "r" }, null, null);
    await store.saveSettings(keeper.id, DEFAULT_SETTINGS);
    await store.saveSnapshot(keeper.id, old);
    await store.saveSnapshot(keeper.id, snap({}));
    assert.equal(await count(keeper.id), 2);
  });
});

test("reconnect dedupes by org/email and rotates tokens in place", async () => {
  await withStore(async (store) => {
    const a = await store.createAccount({ access_token: "a1", refresh_token: "r1" }, "x@acme.com", "org-1", "reddit");
    const share = await store.ensureShareToken(a.id);
    assert.ok(share);
    assert.equal(await store.ensureShareToken(a.id), share);
    const found = await store.findByIdentity("x@acme.com", "org-1");
    assert.equal(found!.id, a.id);
    await store.reconnect(a.id, { access_token: "a2", refresh_token: "r2" });
    const after = (await store.getAccount(a.id))!;
    assert.equal(after.access_token, "a2");
    assert.equal(after.refresh_token, "r2");
    assert.equal(after.share_token, share);
    assert.equal((await store.getAccountByShareToken(share!))!.id, a.id);
    assert.equal(after.source, "reddit");
    assert.equal((await store.listAccounts()).length, 1);
    assert.equal((await store.findByIdentity("other@x.com", "org-1"))!.id, a.id); // org wins
    await store.updateIdentity(a.id, null, null, "Acme");
    const named = (await store.getAccount(a.id))!;
    assert.deepEqual([named.display_name, named.org_id, named.org_name], ["x@acme.com", "org-1", "Acme"]);
  });
});

test("accounts tagged with a sign-up source are still polled; 'local' stays an account type", async () => {
  await withStore(async (store) => {
    const tokens = { access_token: "a", refresh_token: "r" };
    const reddit = await store.createAccount(tokens, null, null, "reddit");
    const spoof = await store.createAccount(tokens, null, null, "local");
    const local = await store.createLocalAccount("x@acme.com");
    assert.equal(spoof.source, "oauth");
    assert.deepEqual(new Set(await store.listAccountIds("oauth")), new Set([reddit.id, spoof.id]));
    assert.deepEqual(await store.listAccountIds("local"), [local.id]);
    await store.setWindowSchedule(reddit.id, 12);
    assert.equal((await store.dueWindowPing(new Date(2026, 11, 3, 12, 0)))?.id, reddit.id);
    assert.equal(await store.findByIdentity("x@acme.com", null), null);
    await assert.rejects(store.reconnect(local.id, tokens));
    await store.reconnect(spoof.id, tokens, "hn");
    assert.equal((await store.getAccount(spoof.id))!.source, "hn");
  });
});

test("importAccounts restores full rows, keeps columns an old backup lacks, and is all or nothing", async () => {
  await withStore(async (store, url) => {
    const ws = await store.createWorkspace("Acme", null);
    const a = await store.createAccount({ access_token: "a1", refresh_token: "r1" }, "x@acme.com", "org-1", "reddit");
    await store.ensureShareToken(a.id);
    await store.setAccountWorkspace(a.id, ws.id);
    await store.claimAccountsForUser("x@acme.com", [a.id]);
    await store.saveSnapshot(a.id, snap({}));
    const local = await store.createLocalAccount("laptop");
    const backup = await store.listAccounts();

    await store.deleteAccount(local.id);
    await store.reconnect(a.id, { access_token: "a2", refresh_token: "r2" });
    await store.importAccounts(backup as unknown as Array<Record<string, unknown>>);
    assert.deepEqual(await store.listAccounts(), backup);
    assert.ok(await store.latestSnapshot(a.id)); // history survives
    const raw = await sql<{ access_token: string }>(url, "SELECT access_token FROM accounts WHERE id = $1", [a.id]);
    assert.notEqual(raw[0].access_token, "a1"); // encrypted at rest

    const { workspace_id, user_email, ...oldRow } = backup.find((r) => r.id === a.id)!;
    await store.importAccounts([{ ...oldRow, access_token: "a3" }]);
    const after = (await store.getAccount(a.id))!;
    assert.deepEqual([after.access_token, after.workspace_id, after.user_email], ["a3", workspace_id, user_email]);

    await assert.rejects(store.importAccounts([{ ...oldRow, access_token: "a4" }, { id: "broken" }]));
    assert.equal((await store.getAccount(a.id))!.access_token, "a3");
  });
});

test("workspaces: trial signup, seat attach, plan flip", async () => {
  await withStore(async (store) => {
    const ws = await store.createWorkspace("Acme", "boss@acme.com");
    assert.ok(ws.admin_key.startsWith("wk_"));
    assert.equal(ws.plan, "trialing");
    assert.equal((await store.getWorkspaceByKey(ws.admin_key))!.id, ws.id);
    assert.equal(await store.getWorkspaceByKey("wk_nope"), null);
    const a = await store.createAccount({ access_token: "a", refresh_token: "r" }, "x@acme.com", "org-1");
    await store.setAccountWorkspace(a.id, ws.id);
    assert.equal((await store.getAccount(a.id))!.workspace_id, ws.id);
    await store.setWorkspacePlan(ws.id, "active");
    assert.equal((await store.getWorkspace(ws.id))!.plan, "active");
    assert.ok(Date.parse(ws.trial_ends_at) - Date.now() > 13 * 86400_000);
  });
});

test("analyticsSummary: funnel by source, returning sessions and rescue stats", async () => {
  await withStore(async (store) => {
    const a = await store.createAccount({ access_token: "a", refresh_token: "r" }, null, null);
    await store.trackEvent({ sessionId: "s1", kind: "pageview", path: "/", source: "reddit" });
    await store.trackEvent({ sessionId: "s1", kind: "connect_click", source: "reddit" });
    await store.trackEvent({ sessionId: "s1", kind: "oauth_complete", source: "reddit", accountId: a.id });
    await store.trackEvent({ sessionId: "s2", kind: "pageview", path: "/" });
    await store.recordAnalyticsEvent({
      path: "/", referrer: null, userAgent: null, sessionId: "s2", accountId: null, ts: new Date(Date.now() - 3 * 86400_000),
    });
    await store.logRescue({ accountId: a.id, modelRequested: "m1", modelServed: "m2", attempts: 3, rescued: true, ok: true });
    await store.logRescue({ accountId: a.id, modelRequested: "m1", modelServed: "m1", attempts: 1, rescued: false, ok: false });

    const s = await store.analyticsSummary(30);
    assert.equal(s.days, 30);
    assert.deepEqual(s.bySource, [
      { source: "(direct)", visits: 2, connect_clicks: 0, oauth_completes: 0 },
      { source: "reddit", visits: 1, connect_clicks: 1, oauth_completes: 1 },
    ]);
    assert.equal(s.returningSessions, 1);
    assert.equal(s.daily.length, 2);
    assert.deepEqual(s.rescue, { requests: 2, rescued: 1, succeeded: 1, refusals: 2 });
    assert.equal((await store.analyticsSummary(1)).returningSessions, 0);

    await store.deleteAccount(a.id);
    assert.equal((await store.analyticsSummary(30)).rescue.requests, 0);
  });
});
