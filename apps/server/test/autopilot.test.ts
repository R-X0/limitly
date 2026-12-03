import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { Store, mergeSettings, parseUsage } from "@claude-usage/core";
import { runAutopilotFor } from "../src/scheduler.js";

function setup(mode: "autopilot" | "fixed" | "off" = "autopilot") {
  const dir = mkdtempSync(path.join(tmpdir(), "cu-autopilot-"));
  const store = new Store(path.join(dir, "t.db"), { encryptionKey: randomBytes(32) });
  const acct = store.createAccount({ access_token: "AT", refresh_token: "RT", expires_in: 3600 }, null, null);
  store.saveSettings(
    acct.id,
    mergeSettings(store.getSettings(acct.id), {
      timezone: "America/New_York",
      workday: { startHour: 9, endHour: 18, days: [1, 2, 3, 4, 5] },
      autopilot: { mode, fixedHour: 8, leadMinutes: null, keepChain: true },
    })
  );
  return { store, id: acct.id };
}

// Wednesday 2026-12-02, 06:03 New York (EST, UTC-5) = 11:03 UTC: inside the 06:00 planned slot.
const AT_SLOT = new Date("2026-12-02T11:03:00Z");

test("autopilot fires the planned start once, sending the account's token", async () => {
  const { store, id } = setup();
  const calls: string[] = [];
  const start = async (o: { access_token: string }) => {
    calls.push(o.access_token);
  };
  assert.equal(await runAutopilotFor(store, id, AT_SLOT, undefined, start), "fired");
  // A second tick inside the same grace window must not fire again.
  assert.equal(await runAutopilotFor(store, id, new Date(AT_SLOT.getTime() + 60_000), undefined, start), null);
  assert.deepEqual(calls, ["AT"]);
  const runs = store.listAutopilotRuns(id);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].slot_key, "2026-12-02@06:00");
  assert.equal(runs[0].status, "fired");
  assert.ok(store.listNotifications(id).some((n) => n.kind === "window_started"));
});

test("autopilot skips (and logs why) when a window is already running", async () => {
  const { store, id } = setup();
  // A window that started at 10:00 UTC and resets at 15:00 UTC is active at 11:03 UTC.
  store.saveSnapshot(id, parseUsage({ five_hour_windows: [{ started_at: "2026-12-02T10:00:00Z", count: 5, limit: 100 }] }, AT_SLOT));
  let called = false;
  const res = await runAutopilotFor(store, id, AT_SLOT, undefined, async () => {
    called = true;
  });
  assert.equal(res, "skipped");
  assert.equal(called, false);
  assert.match(store.listAutopilotRuns(id)[0].detail ?? "", /already running/);
});

test("autopilot records a failure without retrying the same slot", async () => {
  const { store, id } = setup();
  const res = await runAutopilotFor(store, id, AT_SLOT, undefined, async () => {
    throw new Error("window-start ping failed: 429");
  });
  assert.equal(res, "failed");
  const run = store.listAutopilotRuns(id)[0];
  assert.equal(run.status, "failed");
  assert.match(run.detail ?? "", /429/);
  assert.equal(await runAutopilotFor(store, id, new Date(AT_SLOT.getTime() + 120_000), undefined, async () => undefined), null);
});

test("autopilot does nothing outside a slot, on non-workdays, or when off", async () => {
  const { store, id } = setup();
  const never = async () => assert.fail("must not start a window");
  assert.equal(await runAutopilotFor(store, id, new Date("2026-12-02T13:00:00Z"), undefined, never), null); // 08:00 NY
  assert.equal(await runAutopilotFor(store, id, new Date("2026-12-05T11:03:00Z"), undefined, never), null); // Saturday
  const off = setup("off");
  assert.equal(await runAutopilotFor(off.store, off.id, AT_SLOT, undefined, never), null);
});

test("fixed mode fires every day at the fixed local hour, weekends included", async () => {
  const { store, id } = setup("fixed");
  let n = 0;
  const start = async () => {
    n++;
  };
  // Saturday 2026-12-05 08:01 New York = 13:01 UTC.
  assert.equal(await runAutopilotFor(store, id, new Date("2026-12-05T13:01:00Z"), undefined, start), "fired");
  assert.equal(n, 1);
});

import Database from "better-sqlite3";

function backdate(dbFile: string, minutes: number) {
  const db = new Database(dbFile);
  db.prepare(`UPDATE autopilot_runs SET updated_at = datetime('now', '-${minutes} minutes')`).run();
  db.close();
}

test("a failed start is retried (2+ min apart) up to 3 attempts, then settles", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "cu-retry-"));
  const file = path.join(dir, "t.db");
  const store = new Store(file, { encryptionKey: randomBytes(32) });
  const id = store.createAccount({ access_token: "AT", refresh_token: "RT", expires_in: 3600 }, null, null).id;
  store.saveSettings(id, mergeSettings(store.getSettings(id), { timezone: "America/New_York", autopilot: { mode: "autopilot" } }));
  let calls = 0;
  const failing = async () => {
    calls++;
    throw new Error("network blip");
  };
  assert.equal(await runAutopilotFor(store, id, AT_SLOT, undefined, failing), "failed");
  // Immediately after: not yet retryable.
  assert.equal(await runAutopilotFor(store, id, new Date(AT_SLOT.getTime() + 60_000), undefined, failing), null);
  backdate(file, 3);
  assert.equal(await runAutopilotFor(store, id, new Date(AT_SLOT.getTime() + 4 * 60_000), undefined, failing), "failed");
  backdate(file, 3);
  assert.equal(await runAutopilotFor(store, id, new Date(AT_SLOT.getTime() + 7 * 60_000), undefined, failing), "failed");
  backdate(file, 3);
  // Out of attempts: settled.
  assert.equal(await runAutopilotFor(store, id, new Date(AT_SLOT.getTime() + 10 * 60_000), undefined, failing), null);
  assert.equal(calls, 3);
  assert.equal(store.listAutopilotRuns(id)[0].attempts, 3);
});

test("a retry after a failure can succeed", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "cu-retry2-"));
  const file = path.join(dir, "t.db");
  const store = new Store(file, { encryptionKey: randomBytes(32) });
  const id = store.createAccount({ access_token: "AT", refresh_token: "RT", expires_in: 3600 }, null, null).id;
  store.saveSettings(id, mergeSettings(store.getSettings(id), { timezone: "America/New_York", autopilot: { mode: "autopilot" } }));
  await runAutopilotFor(store, id, AT_SLOT, undefined, async () => {
    throw new Error("blip");
  });
  backdate(file, 3);
  assert.equal(await runAutopilotFor(store, id, new Date(AT_SLOT.getTime() + 4 * 60_000), undefined, async () => undefined), "fired");
  assert.equal(store.listAutopilotRuns(id)[0].status, "fired");
});

test("a planned time inside a DST spring-forward gap still fires", async () => {
  const { store, id } = setup("fixed");
  store.saveSettings(id, mergeSettings(store.getSettings(id), { autopilot: { fixedHour: 2 } })); // 02:00 does not exist on 2026-03-08 in New York
  const { zonedTimeToUtc } = await import("@claude-usage/core");
  const at = zonedTimeToUtc("2026-03-08", 120, "America/New_York");
  let fired = 0;
  assert.equal(await runAutopilotFor(store, id, new Date(at.getTime() + 60_000), undefined, async () => void fired++), "fired");
  assert.equal(fired, 1);
});
