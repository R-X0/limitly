import { test } from "node:test";
import assert from "node:assert/strict";
import { seatAdvice, modelCategory } from "../src/advice.js";
import { Store } from "../src/db.js";
import type { UsageSnapshot } from "../src/types.js";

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

test("createAccount defaults missing expires_in to ~8h (never NULL)", () => {
  const store = new Store(":memory:");
  const acc = store.createAccount({ access_token: "a", refresh_token: "r" }, null, null);
  assert.ok(acc.access_token_expires_at);
  const hours = (Date.parse(acc.access_token_expires_at!) - Date.now()) / 3600_000;
  assert.ok(hours > 7.9 && hours <= 8.01, `expected ~8h, got ${hours}`);
});

test("swapTokens keeps an 8h default expiry too", async () => {
  const store = new Store(":memory:");
  const acc = store.createAccount({ access_token: "a", refresh_token: "r" }, null, null);
  await store.forceRefreshToken(acc, async () => new Response(JSON.stringify({ access_token: "a2", refresh_token: "r2" }), { status: 200 }));
  const after = store.getAccount(acc.id)!;
  assert.equal(after.access_token, "a2");
  assert.ok(after.access_token_expires_at);
});

test("snapshot pruning drops rows older than 35 days", () => {
  const store = new Store(":memory:");
  const acc = store.createAccount({ access_token: "a", refresh_token: "r" }, null, null);
  const old = snap({ fetchedAt: new Date(Date.now() - 40 * 86400_000).toISOString() });
  store.saveSnapshot(acc.id, old);
  store.saveSnapshot(acc.id, snap({}));
  const fresh = store.latestSnapshot(acc.id);
  assert.ok(fresh);
  const raw = (store as any).db.prepare("SELECT COUNT(*) AS n FROM usage_snapshots WHERE account_id = ?").get(acc.id);
  assert.equal(raw.n, 1);
});

test("reconnect dedupes by org/email and rotates tokens in place", () => {
  const store = new Store(":memory:");
  const a = store.createAccount({ access_token: "a1", refresh_token: "r1" }, "x@acme.com", "org-1", "reddit");
  store.ensureShareToken(a.id);
  const found = store.findByIdentity("x@acme.com", "org-1");
  assert.equal(found!.id, a.id);
  store.reconnect(a.id, { access_token: "a2", refresh_token: "r2" });
  const after = store.getAccount(a.id)!;
  assert.equal(after.access_token, "a2");
  assert.equal(after.share_token, store.getAccountByShareToken(after.share_token!)!.share_token);
  assert.equal(after.source, "reddit");
  assert.equal(store.listAccounts().length, 1);
  assert.equal(store.findByIdentity("other@x.com", "org-1")!.id, a.id); // org wins
});

test("workspaces: trial signup, seat attach, plan flip", () => {
  const store = new Store(":memory:");
  const ws = store.createWorkspace("Acme", "boss@acme.com");
  assert.ok(ws.admin_key.startsWith("wk_"));
  assert.equal(ws.plan, "trialing");
  assert.equal(store.getWorkspaceByKey(ws.admin_key)!.id, ws.id);
  const a = store.createAccount({ access_token: "a", refresh_token: "r" }, "x@acme.com", "org-1");
  store.setAccountWorkspace(a.id, ws.id);
  assert.equal(store.getAccount(a.id)!.workspace_id, ws.id);
  store.setWorkspacePlan(ws.id, "active");
  assert.equal(store.getWorkspace(ws.id)!.plan, "active");
  assert.ok(Date.parse(ws.trial_ends_at) - Date.now() > 13 * 86400_000);
});
