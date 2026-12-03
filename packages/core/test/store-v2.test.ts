import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { Store } from "../src/db.js";
import { DEFAULT_SETTINGS, mergeSettings } from "../src/settings.js";
import { parseUsage } from "../src/usage.js";
import type { OAuthTokens } from "../src/types.js";
import { newDatabaseUrl, sql, startPostgres, stopPostgres } from "./testdb.js";

const TOKENS = { access_token: "AT", refresh_token: "RT", expires_in: 3600 } as OAuthTokens;

async function withStore(fn: (store: Store, url: string) => Promise<void>): Promise<void> {
  const url = await newDatabaseUrl();
  const store = new Store("t.db", { encryptionKey: randomBytes(32), connectionString: url });
  try {
    await fn(store, url);
  } finally {
    try {
      await store.close();
    } catch {
      /* already closed */
    }
  }
}

function snapshotAt(iso: string, count = 10) {
  return parseUsage({ five_hour_windows: [{ started_at: "2026-12-02T08:00:00Z", count, limit: 100 }] }, new Date(iso));
}

function rawCount(url: string, sqlText: string, ...args: unknown[]): Promise<number> {
  return sql<{ n: string }>(url, sqlText, args).then((rows) => Number(rows[0]?.n ?? 0));
}

before(() => startPostgres());
after(() => stopPostgres());

test("getSettings returns defaults for a new account; saveSettings round-trips", async () => {
  await withStore(async (store) => {
    const a = await store.createAccount(TOKENS, "me", null);
    assert.deepEqual(await store.getSettings(a.id), DEFAULT_SETTINGS);
    const next = mergeSettings(await store.getSettings(a.id), { timezone: "Asia/Kolkata", autopilot: { mode: "autopilot" } });
    await store.saveSettings(a.id, next);
    assert.deepEqual(await store.getSettings(a.id), next);
    // overwrite (upsert), not a second row
    await store.saveSettings(a.id, mergeSettings(next, { workday: { startHour: 8 } }));
    assert.equal((await store.getSettings(a.id)).workday.startHour, 8);
  });
});

test("legacy account with window_schedule_hour and no settings row reads as fixed mode", async () => {
  await withStore(async (store, url) => {
    const a = await store.createAccount(TOKENS, null, null);
    await sql(url, "UPDATE accounts SET window_schedule_hour = 7 WHERE id = $1", [a.id]);
    const s = await store.getSettings(a.id);
    assert.equal(s.autopilot.mode, "fixed");
    assert.equal(s.autopilot.fixedHour, 7);
    assert.equal(s.timezone, "UTC");
  });
});

test("getSettings falls back to defaults on a corrupt settings row", async () => {
  await withStore(async (store, url) => {
    const a = await store.createAccount(TOKENS, null, null);
    await sql(url, "INSERT INTO account_settings (account_id, data, updated_at) VALUES ($1, $2, $3)", [
      a.id,
      "{not json",
      new Date().toISOString(),
    ]);
    assert.deepEqual(await store.getSettings(a.id), DEFAULT_SETTINGS);
  });
});

test("saveSettings keeps the legacy window_schedule_hour column in step", async () => {
  await withStore(async (store, url) => {
    const a = await store.createAccount(TOKENS, null, null);
    const hour = () =>
      rawCount(url, "SELECT COALESCE(window_schedule_hour, -1) AS n FROM accounts WHERE id = $1", a.id);
    await store.saveSettings(a.id, mergeSettings(DEFAULT_SETTINGS, { autopilot: { mode: "fixed", fixedHour: 6 } }));
    assert.equal(await hour(), 6);
    await store.saveSettings(a.id, mergeSettings(DEFAULT_SETTINGS, { autopilot: { mode: "autopilot" } }));
    assert.equal(await hour(), -1);
  });
});

test("setWindowSchedule keeps settings in sync", async () => {
  await withStore(async (store) => {
    const a = await store.createAccount(TOKENS, null, null);
    await store.saveSettings(a.id, mergeSettings(DEFAULT_SETTINGS, { timezone: "America/New_York" }));
    await store.setWindowSchedule(a.id, 5);
    let s = await store.getSettings(a.id);
    assert.equal(s.autopilot.mode, "fixed");
    assert.equal(s.autopilot.fixedHour, 5);
    assert.equal(s.timezone, "America/New_York"); // other settings preserved
    assert.equal((await store.getAccount(a.id))!.window_schedule_hour, 5);

    await store.setWindowSchedule(a.id, null);
    s = await store.getSettings(a.id);
    assert.equal(s.autopilot.mode, "off");
    assert.equal((await store.getAccount(a.id))!.window_schedule_hour, null);
  });
});

test("addNotificationOnce dedupes per account; unreadCount / markNotificationsRead", async () => {
  await withStore(async (store) => {
    const a = await store.createAccount(TOKENS, null, null);
    const b = await store.createAccount(TOKENS, null, null);
    assert.equal(await store.addNotificationOnce(a.id, "threshold", "50%", "t50:w1"), true);
    assert.equal(await store.addNotificationOnce(a.id, "threshold", "50% again", "t50:w1"), false);
    assert.equal(await store.addNotificationOnce(a.id, "threshold", "75%", "t75:w1"), true);
    assert.equal(await store.addNotificationOnce(b.id, "threshold", "50%", "t50:w1"), true); // other account
    await store.addNotification(a.id, "info", "legacy, no key");
    await store.addNotification(a.id, "info", "legacy, no key"); // NULL keys never collide

    assert.equal(await store.unreadCount(a.id), 4);
    assert.equal(await store.unreadCount(b.id), 1);
    const list = await store.listNotifications(a.id);
    assert.equal(list.length, 4);
    assert.equal(list.filter((n) => n.dedupe_key === "t50:w1")[0].message, "50%");

    await store.markNotificationsRead(a.id);
    assert.equal(await store.unreadCount(a.id), 0);
    assert.equal(await store.unreadCount(b.id), 1);
    assert.ok((await store.listNotifications(a.id)).every((n) => n.read_at !== null));

    await store.addNotificationOnce(a.id, "pace", "new", "pace:w1");
    assert.equal(await store.unreadCount(a.id), 1);
    assert.equal((await store.listNotifications(a.id, 2)).length, 2);
  });
});

test("recordAutopilotRun records once per slot key; autopilotSlotKeys", async () => {
  await withStore(async (store) => {
    const a = await store.createAccount(TOKENS, null, null);
    const b = await store.createAccount(TOKENS, null, null);
    assert.equal(await store.recordAutopilotRun(a.id, "2026-12-02@06:00", "fired", null), true);
    assert.equal(await store.recordAutopilotRun(a.id, "2026-12-02@06:00", "skipped", "dup"), false);
    assert.equal(await store.recordAutopilotRun(b.id, "2026-12-02@06:00", "skipped", "window running"), true);
    assert.equal(await store.recordAutopilotRun(a.id, "2026-12-02@11:00", "manual", null), true);

    const keys = await store.autopilotSlotKeys(a.id, new Date(Date.now() - 3600_000).toISOString());
    assert.deepEqual([...keys].sort(), ["2026-12-02@06:00", "2026-12-02@11:00"]);
    assert.equal((await store.autopilotSlotKeys(a.id, new Date(Date.now() + 3600_000).toISOString())).size, 0);

    const runs = await store.listAutopilotRuns(a.id);
    assert.equal(runs.length, 2);
    assert.equal(runs.find((r) => r.slot_key === "2026-12-02@06:00")!.status, "fired"); // first write wins

    await store.updateAutopilotRun(a.id, "2026-12-02@06:00", "failed", "HTTP 500");
    const updated = (await store.listAutopilotRuns(a.id)).find((r) => r.slot_key === "2026-12-02@06:00")!;
    assert.equal(updated.status, "failed");
    assert.equal(updated.detail, "HTTP 500");
  });
});

test("snapshotsSince returns ordered snapshots from a cutoff; pruneSnapshots removes older ones", async () => {
  await withStore(async (store) => {
    const a = await store.createAccount(TOKENS, null, null);
    const b = await store.createAccount(TOKENS, null, null);
    for (const [iso, n] of [["2026-12-02T10:00:00Z", 30], ["2026-11-01T10:00:00Z", 10], ["2026-11-20T10:00:00Z", 20]] as const) {
      await store.saveSnapshot(a.id, snapshotAt(iso, n));
    }
    await store.saveSnapshot(b.id, snapshotAt("2026-11-01T10:00:00Z", 5));

    const since = await store.snapshotsSince(a.id, "2026-11-20T10:00:00.000Z");
    assert.deepEqual(since.map((p) => p.fetchedAt), ["2026-11-20T10:00:00.000Z", "2026-12-02T10:00:00.000Z"]); // inclusive, ascending
    assert.equal(since[1].snapshot.fiveHour!.used, 30);
    assert.equal((await store.snapshotsSince(a.id, "2000-01-01T00:00:00.000Z")).length, 3);

    assert.equal(await store.pruneSnapshots(a.id, "2026-11-20T10:00:00.000Z"), 1); // strictly older only
    assert.equal((await store.snapshotsSince(a.id, "2000-01-01T00:00:00.000Z")).length, 2);
    assert.equal((await store.snapshotsSince(b.id, "2000-01-01T00:00:00.000Z")).length, 1); // other account untouched
    assert.equal(await store.pruneSnapshots(a.id, "2026-11-20T10:00:00.000Z"), 0);
  });
});

test("rotateApiKey invalidates the old key", async () => {
  await withStore(async (store) => {
    const a = await store.createAccount(TOKENS, null, null);
    const old = a.api_key;
    const fresh = await store.rotateApiKey(a.id);
    assert.notEqual(fresh, old);
    assert.match(fresh, /^[0-9a-f]{48}$/);
    assert.equal(await store.getAccountByKey(old), null);
    assert.equal((await store.getAccountByKey(fresh))!.id, a.id);
    assert.equal((await store.getAccountByKey(fresh))!.access_token, "AT");
  });
});

test("deleteAccount removes every row for the account and nothing else", async () => {
  await withStore(async (store, url) => {
    const a = await store.createAccount(TOKENS, null, null);
    const b = await store.createAccount(TOKENS, null, null);
    for (const id of [a.id, b.id]) {
      await store.saveSnapshot(id, snapshotAt("2026-12-02T10:00:00Z"));
      await store.addNotificationOnce(id, "threshold", "x", "k");
      await store.saveSettings(id, DEFAULT_SETTINGS);
      await store.recordAutopilotRun(id, "2026-12-02@06:00", "fired", null);
    }
    await store.deleteAccount(a.id);
    assert.equal(await store.getAccount(a.id), null);
    assert.ok(await store.getAccount(b.id));
    await store.close();
    for (const table of ["usage_snapshots", "notifications", "account_settings", "autopilot_runs"]) {
      assert.equal(await rawCount(url, `SELECT COUNT(*) AS n FROM ${table} WHERE account_id = $1`, a.id), 0, table);
      assert.equal(await rawCount(url, `SELECT COUNT(*) AS n FROM ${table} WHERE account_id = $1`, b.id), 1, table);
    }
    assert.equal(await rawCount(url, "SELECT COUNT(*) AS n FROM accounts"), 1);
  });
});

test("concurrent token refreshes are single-flight (refresh tokens are single-use)", async () => {
  await withStore(async (store) => {
    const acct = await store.createAccount(TOKENS, null, null);
    let calls = 0;
    const fetchImpl = (async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 30));
      return new Response(JSON.stringify({ access_token: `AT${calls}`, refresh_token: `RT${calls}`, expires_in: 3600 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    const [a, b] = await Promise.all([store.forceRefreshToken(acct, fetchImpl), store.forceRefreshToken(acct, fetchImpl)]);
    assert.equal(calls, 1);
    assert.equal(a, b);
    assert.equal((await store.getAccount(acct.id))!.refresh_token, "RT1");
  });
});
