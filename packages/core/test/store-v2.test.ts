import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import Database from "better-sqlite3";
import { Store } from "../src/db.js";
import { DEFAULT_SETTINGS, mergeSettings } from "../src/settings.js";
import { parseUsage } from "../src/usage.js";
import type { OAuthTokens } from "../src/types.js";

const TOKENS = { access_token: "AT", refresh_token: "RT", expires_in: 3600 } as OAuthTokens;

function withStore(fn: (store: Store, file: string) => void): void {
  const dir = mkdtempSync(path.join(tmpdir(), "cu-store-v2-"));
  const file = path.join(dir, "t.db");
  const store = new Store(file, { encryptionKey: randomBytes(32) });
  try {
    fn(store, file);
  } finally {
    try {
      store.close();
    } catch {
      /* already closed */
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

function snapshotAt(iso: string, count = 10) {
  return parseUsage({ five_hour_windows: [{ started_at: "2026-12-02T08:00:00Z", count, limit: 100 }] }, new Date(iso));
}

function rawCount(file: string, sql: string, ...args: unknown[]): number {
  const db = new Database(file, { readonly: true });
  try {
    return (db.prepare(sql).get(...args) as { n: number }).n;
  } finally {
    db.close();
  }
}

test("getSettings returns defaults for a new account; saveSettings round-trips", () => {
  withStore((store) => {
    const a = store.createAccount(TOKENS, "me", null);
    assert.deepEqual(store.getSettings(a.id), DEFAULT_SETTINGS);
    const next = mergeSettings(store.getSettings(a.id), { timezone: "Asia/Kolkata", autopilot: { mode: "autopilot" } });
    store.saveSettings(a.id, next);
    assert.deepEqual(store.getSettings(a.id), next);
    // overwrite (upsert), not a second row
    store.saveSettings(a.id, mergeSettings(next, { workday: { startHour: 8 } }));
    assert.equal(store.getSettings(a.id).workday.startHour, 8);
  });
});

test("legacy account with window_schedule_hour and no settings row reads as fixed mode", () => {
  withStore((store, file) => {
    const a = store.createAccount(TOKENS, null, null);
    const db = new Database(file);
    db.prepare("UPDATE accounts SET window_schedule_hour = 7 WHERE id = ?").run(a.id);
    db.close();
    const s = store.getSettings(a.id);
    assert.equal(s.autopilot.mode, "fixed");
    assert.equal(s.autopilot.fixedHour, 7);
    assert.equal(s.timezone, "UTC");
  });
});

test("getSettings falls back to defaults on a corrupt settings row", () => {
  withStore((store, file) => {
    const a = store.createAccount(TOKENS, null, null);
    const db = new Database(file);
    db.prepare("INSERT INTO account_settings (account_id, data) VALUES (?, ?)").run(a.id, "{not json");
    db.close();
    assert.deepEqual(store.getSettings(a.id), DEFAULT_SETTINGS);
  });
});

test("saveSettings keeps the legacy window_schedule_hour column in step", () => {
  withStore((store, file) => {
    const a = store.createAccount(TOKENS, null, null);
    const hour = () => rawCount(file, "SELECT COALESCE(window_schedule_hour, -1) AS n FROM accounts WHERE id = ?", a.id);
    store.saveSettings(a.id, mergeSettings(DEFAULT_SETTINGS, { autopilot: { mode: "fixed", fixedHour: 6 } }));
    assert.equal(hour(), 6);
    store.saveSettings(a.id, mergeSettings(DEFAULT_SETTINGS, { autopilot: { mode: "autopilot" } }));
    assert.equal(hour(), -1);
  });
});

test("setWindowSchedule keeps settings in sync", () => {
  withStore((store) => {
    const a = store.createAccount(TOKENS, null, null);
    store.saveSettings(a.id, mergeSettings(DEFAULT_SETTINGS, { timezone: "America/New_York" }));
    store.setWindowSchedule(a.id, 5);
    let s = store.getSettings(a.id);
    assert.equal(s.autopilot.mode, "fixed");
    assert.equal(s.autopilot.fixedHour, 5);
    assert.equal(s.timezone, "America/New_York"); // other settings preserved
    assert.equal(store.getAccount(a.id)!.window_schedule_hour, 5);

    store.setWindowSchedule(a.id, null);
    s = store.getSettings(a.id);
    assert.equal(s.autopilot.mode, "off");
    assert.equal(store.getAccount(a.id)!.window_schedule_hour, null);
  });
});

test("addNotificationOnce dedupes per account; unreadCount / markNotificationsRead", () => {
  withStore((store) => {
    const a = store.createAccount(TOKENS, null, null);
    const b = store.createAccount(TOKENS, null, null);
    assert.equal(store.addNotificationOnce(a.id, "threshold", "50%", "t50:w1"), true);
    assert.equal(store.addNotificationOnce(a.id, "threshold", "50% again", "t50:w1"), false);
    assert.equal(store.addNotificationOnce(a.id, "threshold", "75%", "t75:w1"), true);
    assert.equal(store.addNotificationOnce(b.id, "threshold", "50%", "t50:w1"), true); // other account
    store.addNotification(a.id, "info", "legacy, no key");
    store.addNotification(a.id, "info", "legacy, no key"); // NULL keys never collide

    assert.equal(store.unreadCount(a.id), 4);
    assert.equal(store.unreadCount(b.id), 1);
    const list = store.listNotifications(a.id);
    assert.equal(list.length, 4);
    assert.equal(list.filter((n) => n.dedupe_key === "t50:w1")[0].message, "50%");

    store.markNotificationsRead(a.id);
    assert.equal(store.unreadCount(a.id), 0);
    assert.equal(store.unreadCount(b.id), 1);
    assert.ok(store.listNotifications(a.id).every((n) => n.read_at !== null));

    store.addNotificationOnce(a.id, "pace", "new", "pace:w1");
    assert.equal(store.unreadCount(a.id), 1);
    assert.equal(store.listNotifications(a.id, 2).length, 2);
  });
});

test("recordAutopilotRun records once per slot key; autopilotSlotKeys", () => {
  withStore((store) => {
    const a = store.createAccount(TOKENS, null, null);
    const b = store.createAccount(TOKENS, null, null);
    assert.equal(store.recordAutopilotRun(a.id, "2026-12-02@06:00", "fired", null), true);
    assert.equal(store.recordAutopilotRun(a.id, "2026-12-02@06:00", "skipped", "dup"), false);
    assert.equal(store.recordAutopilotRun(b.id, "2026-12-02@06:00", "skipped", "window running"), true);
    assert.equal(store.recordAutopilotRun(a.id, "2026-12-02@11:00", "manual", null), true);

    const keys = store.autopilotSlotKeys(a.id, new Date(Date.now() - 3600_000).toISOString());
    assert.deepEqual([...keys].sort(), ["2026-12-02@06:00", "2026-12-02@11:00"]);
    assert.equal(store.autopilotSlotKeys(a.id, new Date(Date.now() + 3600_000).toISOString()).size, 0);

    const runs = store.listAutopilotRuns(a.id);
    assert.equal(runs.length, 2);
    assert.equal(runs.find((r) => r.slot_key === "2026-12-02@06:00")!.status, "fired"); // first write wins

    store.updateAutopilotRun(a.id, "2026-12-02@06:00", "failed", "HTTP 500");
    const updated = store.listAutopilotRuns(a.id).find((r) => r.slot_key === "2026-12-02@06:00")!;
    assert.equal(updated.status, "failed");
    assert.equal(updated.detail, "HTTP 500");
  });
});

test("snapshotsSince returns ordered snapshots from a cutoff; pruneSnapshots removes older ones", () => {
  withStore((store) => {
    const a = store.createAccount(TOKENS, null, null);
    const b = store.createAccount(TOKENS, null, null);
    for (const [iso, n] of [["2026-12-02T10:00:00Z", 30], ["2026-11-01T10:00:00Z", 10], ["2026-11-20T10:00:00Z", 20]] as const) {
      store.saveSnapshot(a.id, snapshotAt(iso, n));
    }
    store.saveSnapshot(b.id, snapshotAt("2026-11-01T10:00:00Z", 5));

    const since = store.snapshotsSince(a.id, "2026-11-20T10:00:00.000Z");
    assert.deepEqual(since.map((p) => p.fetchedAt), ["2026-11-20T10:00:00.000Z", "2026-12-02T10:00:00.000Z"]); // inclusive, ascending
    assert.equal(since[1].snapshot.fiveHour!.used, 30);
    assert.equal(store.snapshotsSince(a.id, "2000-01-01T00:00:00.000Z").length, 3);

    assert.equal(store.pruneSnapshots(a.id, "2026-11-20T10:00:00.000Z"), 1); // strictly older only
    assert.equal(store.snapshotsSince(a.id, "2000-01-01T00:00:00.000Z").length, 2);
    assert.equal(store.snapshotsSince(b.id, "2000-01-01T00:00:00.000Z").length, 1); // other account untouched
    assert.equal(store.pruneSnapshots(a.id, "2026-11-20T10:00:00.000Z"), 0);
  });
});

test("rotateApiKey invalidates the old key", () => {
  withStore((store) => {
    const a = store.createAccount(TOKENS, null, null);
    const old = a.api_key;
    const fresh = store.rotateApiKey(a.id);
    assert.notEqual(fresh, old);
    assert.match(fresh, /^[0-9a-f]{48}$/);
    assert.equal(store.getAccountByKey(old), null);
    assert.equal(store.getAccountByKey(fresh)!.id, a.id);
    assert.equal(store.getAccountByKey(fresh)!.access_token, "AT");
  });
});

test("deleteAccount removes every row for the account and nothing else", () => {
  withStore((store, file) => {
    const a = store.createAccount(TOKENS, null, null);
    const b = store.createAccount(TOKENS, null, null);
    for (const id of [a.id, b.id]) {
      store.saveSnapshot(id, snapshotAt("2026-12-02T10:00:00Z"));
      store.addNotificationOnce(id, "threshold", "x", "k");
      store.saveSettings(id, DEFAULT_SETTINGS);
      store.recordAutopilotRun(id, "2026-12-02@06:00", "fired", null);
    }
    store.deleteAccount(a.id);
    assert.equal(store.getAccount(a.id), null);
    assert.ok(store.getAccount(b.id));
    store.close();
    for (const table of ["usage_snapshots", "notifications", "account_settings", "autopilot_runs"]) {
      assert.equal(rawCount(file, `SELECT COUNT(*) AS n FROM ${table} WHERE account_id = ?`, a.id), 0, table);
      assert.equal(rawCount(file, `SELECT COUNT(*) AS n FROM ${table} WHERE account_id = ?`, b.id), 1, table);
    }
    assert.equal(rawCount(file, "SELECT COUNT(*) AS n FROM accounts"), 1);
  });
});

test("concurrent token refreshes are single-flight (refresh tokens are single-use)", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "cu-refresh-"));
  const store = new Store(path.join(dir, "t.db"), { encryptionKey: randomBytes(32) });
  try {
    const acct = store.createAccount(TOKENS, null, null);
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
    assert.equal(store.getAccount(acct.id)!.refresh_token, "RT1");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
