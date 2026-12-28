import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { detectDrain, analyzeDrainForAccount } from "../src/drain.js";
import type { DrainPoint } from "../src/drain.js";
import { Store } from "../src/db.js";
import type { OAuthTokens, UsageSnapshot } from "../src/types.js";
import { newDatabaseUrl, startPostgres, stopPostgres } from "./testdb.js";

const T0 = Date.parse("2026-12-02T10:00:00Z");
const min = (m: number) => new Date(T0 + m * 60_000).toISOString();
const RESET = min(240); // window started 08:00, resets 14:00

/** A reading at minute `m` with 5h usage `pct` (0-100) and weekly usage `weekly` (0-100). */
function point(m: number, pct: number | null, opts: { resetsAt?: string; weekly?: number | null } = {}): DrainPoint {
  const fetchedAt = min(m);
  const resetsAt = opts.resetsAt ?? RESET;
  const snapshot: UsageSnapshot = {
    fiveHour: pct === null ? null : {
      startedAt: new Date(Date.parse(resetsAt) - 5 * 3_600_000).toISOString(),
      used: pct,
      limit: 100,
      pct: pct / 100,
      resetsAt,
      minutesToReset: (Date.parse(resetsAt) - Date.parse(fetchedAt)) / 60_000,
      perModel: [],
    },
    recentWindows: [],
    weekly: { used: 0, limit: 100, pct: opts.weekly == null ? null : opts.weekly / 100, resetsAt: min(5000), minutesToReset: null },
    resetGrants: null,
    extraUsage: null,
    useItOrLoseIt: false,
    burnRateEta: null,
    fetchedAt,
  };
  return { fetchedAt, snapshot };
}

test("flags a jump of more than 8 points within 30 minutes, measured from the lowest reading", () => {
  const events = detectDrain([point(0, 30), point(10, 32), point(18, 42)]);
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, "fast_burn");
  assert.equal(events[0].scope, "5h");
  assert.equal(events[0].fromPct, 30);
  assert.equal(events[0].toPct, 42);
  assert.equal(events[0].minutes, 18);
  assert.equal(events[0].detectedAt, min(18));
});

test("catches a burn spread over many 30-second polls", () => {
  const history = Array.from({ length: 41 }, (_, i) => point(i * 0.5, 20 + i * 0.25)); // +10 points over 20 min
  const [e] = detectDrain(history);
  assert.equal(e?.kind, "fast_burn");
  assert.equal(e.minutes, 20);
});

test("ignores jumps of exactly 8 points, older than 30 minutes, or across a window reset", () => {
  assert.deepEqual(detectDrain([point(0, 30), point(20, 38)]), []);
  assert.deepEqual(detectDrain([point(0, 10), point(31, 40)]), []);
  // New window: 5% -> 20% is not a jump inside one window.
  assert.deepEqual(
    detectDrain([point(0, 5, { resetsAt: min(10) }), point(15, 20, { resetsAt: min(310) })]).filter((e) => e.kind === "fast_burn"),
    []
  );
});

test("does not re-flag the same burn after it was reported", () => {
  const history = [point(0, 30), point(10, 40), point(15, 41)];
  assert.equal(detectDrain(history).length, 1);
  // The burn completed at minute 10 is already stored; 40 -> 41 is not a new burn.
  assert.deepEqual(detectDrain(history, { "5h": min(10) }), []);
  // But another 8+ points on top of it is.
  assert.equal(detectDrain([...history, point(25, 50)], { "5h": min(10) })[0]?.fromPct, 40);
});

test("flags weekly fast burns separately", () => {
  const events = detectDrain([point(0, 10, { weekly: 40 }), point(12, 12, { weekly: 51 })]);
  assert.deepEqual(events.map((e) => [e.kind, e.scope, e.toPct - e.fromPct]), [["fast_burn", "weekly", 11]]);
});

test("flags a 5-hour window that reset with more than 15% unused", () => {
  const events = detectDrain([point(230, 83), point(245, 2, { resetsAt: min(545) })]);
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, "expired_unused");
  assert.equal(events[0].fromPct, 83);
  assert.equal(events[0].detectedAt, RESET);
  // 90% used leaves 10%, exactly 85% leaves exactly 15%: not drains. No window after the reset counts too.
  assert.deepEqual(detectDrain([point(230, 90), point(245, null)]), []);
  assert.deepEqual(detectDrain([point(230, 85), point(245, null)]), []);
  assert.equal(detectDrain([point(230, 50), point(245, null)])[0]?.kind, "expired_unused");
  // Still inside the window: nothing expired yet.
  assert.deepEqual(detectDrain([point(200, 20), point(210, 21)]), []);
});

// ---- store round trip ----

before(() => startPostgres());
after(() => stopPostgres());

test("analyzeDrainForAccount stores events once and they show up in listDrainEvents", async () => {
  const url = await newDatabaseUrl();
  const store = new Store("t.db", { encryptionKey: randomBytes(32), connectionString: url });
  try {
    const a = await store.createAccount({ access_token: "AT", refresh_token: "RT", expires_in: 3600 } as OAuthTokens, "me", null);
    const now = Date.now();
    const at = (m: number) => new Date(now + m * 60_000);
    const resetsAt = at(-1).toISOString(); // the window just expired
    const snap = (m: number, pct: number | null, r: string): UsageSnapshot => ({
      ...point(0, pct ?? 0, { resetsAt: r }).snapshot,
      fiveHour: pct === null ? null : { ...point(0, pct, { resetsAt: r }).snapshot.fiveHour!, resetsAt: r },
      fetchedAt: at(m).toISOString(),
    });
    // Burn inside the old window, then a reading after it reset with 30% left.
    await store.saveSnapshot(a.id, snap(-25, 50, resetsAt));
    await store.saveSnapshot(a.id, snap(-10, 70, resetsAt));
    let stored = await analyzeDrainForAccount(store, a.id, at(-10));
    assert.deepEqual(stored.map((e) => e.kind), ["fast_burn"]);
    await store.saveSnapshot(a.id, snap(0, 3, at(299).toISOString()));
    stored = await analyzeDrainForAccount(store, a.id, at(0));
    assert.deepEqual(stored.map((e) => e.kind), ["expired_unused"]);
    // Re-running on the same readings stores nothing new.
    assert.deepEqual(await analyzeDrainForAccount(store, a.id, at(0)), []);
    const rows = await store.listDrainEvents(a.id);
    // Newest first: the reset (1 min ago) after the burn (10 min ago).
    assert.deepEqual(rows.map((r) => [r.kind, r.from_pct, r.to_pct, r.minutes]), [["expired_unused", 70, 0, null], ["fast_burn", 50, 70, 15]]);
    // Deleting the account removes its drain events too.
    await store.deleteAccount(a.id);
    assert.deepEqual(await store.listDrainEvents(a.id), []);
  } finally {
    await store.close();
  }
});
