import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_SETTINGS } from "../src/settings.js";
import type { Settings } from "../src/settings.js";
import { evaluateAlerts, highestThreshold, inQuietHours } from "../src/alerts.js";
import type { Alert } from "../src/alerts.js";
import { parseUsage } from "../src/usage.js";
import type { UsageSnapshot } from "../src/types.js";

const WIN = "2026-12-02T13:00:00Z"; // resets 18:00Z
const WEEK_START = "2026-11-30T00:00:00Z"; // weekly resets 2026-12-07T00:00Z

function snap(now: string, count: number, opts: { started?: string; limit?: number; weekly?: number; weeklyLimit?: number } = {}): UsageSnapshot {
  return parseUsage(
    {
      five_hour_windows: [{ started_at: opts.started ?? WIN, count, limit: opts.limit ?? 100 }],
      weekly:
        opts.weekly === undefined
          ? undefined
          : { current: { started_at: WEEK_START, count: opts.weekly, limit: opts.weeklyLimit ?? 500 } },
    },
    new Date(now)
  );
}

function cfg(mut: (s: Settings) => void = () => {}): Settings {
  const s = structuredClone(DEFAULT_SETTINGS);
  mut(s);
  return s;
}

const kinds = (alerts: Alert[]) => alerts.map((a) => a.kind).sort();
const byKind = (alerts: Alert[], kind: Alert["kind"]) => alerts.filter((a) => a.kind === kind);

test("highestThreshold", () => {
  assert.equal(highestThreshold(null, [50]), null);
  assert.equal(highestThreshold(0.49, [50, 75]), null);
  assert.equal(highestThreshold(0.5, [50, 75]), 50);
  assert.equal(highestThreshold(0.8, [90, 50, 75]), 75);
  assert.equal(highestThreshold(1, [50, 75, 90]), 90);
  assert.equal(highestThreshold(1, []), null);
});

test("only the highest crossed 5-hour threshold is emitted, keyed by window", () => {
  const now = "2026-12-02T14:00:00Z";
  const alerts = evaluateAlerts(null, snap(now, 80), cfg(), new Date(now));
  const t = byKind(alerts, "threshold");
  assert.equal(t.length, 1);
  assert.equal(t[0].dedupeKey, `t75:${WIN}`);
  assert.match(t[0].message, /80%/);
  assert.match(t[0].message, /18:00/);

  const below = evaluateAlerts(null, snap(now, 49), cfg(), new Date(now));
  assert.equal(byKind(below, "threshold").length, 0);
});

test("threshold messages use the account timezone", () => {
  const now = "2026-12-02T14:00:00Z";
  const alerts = evaluateAlerts(null, snap(now, 92), cfg((s) => (s.timezone = "Asia/Kolkata")), new Date(now));
  const t = byKind(alerts, "threshold")[0];
  assert.equal(t.dedupeKey, `t90:${WIN}`);
  assert.match(t.message, /23:30/); // 18:00Z = 23:30 IST
});

test("no window alerts once the window has already reset", () => {
  const parsedAt = "2026-12-02T17:50:00Z";
  const alerts = evaluateAlerts(null, snap(parsedAt, 95), cfg(), new Date("2026-12-02T18:01:00Z"));
  assert.deepEqual(kinds(alerts), []);
});

test("quota_reset when the window startedAt changes and the previous window had usage", () => {
  const prev = snap("2026-12-02T12:50:00Z", 40, { started: "2026-12-02T08:00:00Z" });
  const now = "2026-12-02T13:05:00Z";
  const next = snap(now, 1);
  const alerts = evaluateAlerts(prev, next, cfg(), new Date(now));
  const r = byKind(alerts, "quota_reset");
  assert.equal(r.length, 1);
  assert.equal(r[0].dedupeKey, `reset:${WIN}`);
  assert.match(r[0].message, /18:00/);

  const unused = snap("2026-12-02T12:50:00Z", 0, { started: "2026-12-02T08:00:00Z" });
  assert.equal(byKind(evaluateAlerts(unused, next, cfg(), new Date(now)), "quota_reset").length, 0);
  const same = snap("2026-12-02T13:02:00Z", 1);
  assert.equal(byKind(evaluateAlerts(same, next, cfg(), new Date(now)), "quota_reset").length, 0);
  assert.equal(byKind(evaluateAlerts(null, next, cfg(), new Date(now)), "quota_reset").length, 0);
  assert.equal(byKind(evaluateAlerts(prev, next, cfg((s) => (s.alerts.resetNotice = false)), new Date(now)), "quota_reset").length, 0);
});

test("use_it_or_lose_it only within useItLeadMinutes of reset and with enough headroom", () => {
  const at = (now: string, count: number, s = cfg()) => byKind(evaluateAlerts(null, snap(now, count), s, new Date(now)), "use_it_or_lose_it");

  const hit = at("2026-12-02T17:40:00Z", 50); // 20 min left, 50% headroom
  assert.equal(hit.length, 1);
  assert.equal(hit[0].dedupeKey, `uioli:${WIN}`);
  assert.match(hit[0].message, /50%/);
  assert.match(hit[0].message, /20m/);

  assert.equal(at("2026-12-02T17:00:00Z", 50).length, 0); // 60 min left > 30
  assert.equal(at("2026-12-02T17:30:00Z", 50).length, 1); // exactly 30 min
  assert.equal(at("2026-12-02T17:40:00Z", 95).length, 0); // 5% headroom < 10
  assert.equal(at("2026-12-02T17:40:00Z", 90).length, 1); // exactly 10% headroom
  assert.equal(at("2026-12-02T17:00:00Z", 50, cfg((s) => (s.alerts.useItLeadMinutes = 60))).length, 1);
  assert.equal(at("2026-12-02T17:40:00Z", 50, cfg((s) => (s.alerts.useItOrLoseIt = false))).length, 0);
});

test("pace warning when the burn-rate ETA is at least 15 minutes before reset", () => {
  const now = "2026-12-02T14:00:00Z";
  // 50 used in 1h of 100 -> empty at 15:00, 3h before the 18:00 reset
  const fast = evaluateAlerts(null, snap(now, 50), cfg(), new Date(now));
  const p = byKind(fast, "pace");
  assert.equal(p.length, 1);
  assert.equal(p[0].dedupeKey, `pace:${WIN}`);
  assert.match(p[0].message, /15:00/);
  assert.match(p[0].message, /3h 0m/);

  // 20 used in 1h -> ETA at/after reset: no warning
  assert.equal(byKind(evaluateAlerts(null, snap(now, 20), cfg(), new Date(now)), "pace").length, 0);

  // ETA 10 minutes before reset: below the 15-minute bar
  const late = snap(now, 50);
  late.burnRateEta = "2026-12-02T17:50:00.000Z";
  assert.equal(byKind(evaluateAlerts(null, late, cfg(), new Date(now)), "pace").length, 0);
  const edge = snap(now, 50);
  edge.burnRateEta = "2026-12-02T17:45:00.000Z";
  assert.equal(byKind(evaluateAlerts(null, edge, cfg(), new Date(now)), "pace").length, 1);

  // Already exhausted: no pace warning (the threshold covers it)
  assert.equal(byKind(evaluateAlerts(null, snap(now, 100), cfg(), new Date(now)), "pace").length, 0);
  assert.equal(byKind(evaluateAlerts(null, snap(now, 50), cfg((s) => (s.alerts.paceWarning = false)), new Date(now)), "pace").length, 0);
});

test("weekly threshold + weekly pace", () => {
  const now = "2026-12-02T15:00:00Z"; // 37.5% through the week
  const alerts = evaluateAlerts(null, snap(now, 0, { weekly: 400 }), cfg(), new Date(now));
  const wt = byKind(alerts, "weekly_threshold");
  assert.equal(wt.length, 1);
  assert.equal(wt[0].dedupeKey, "wk75:2026-12-07T00:00:00.000Z");
  assert.match(wt[0].message, /80%/);
  const wp = byKind(alerts, "weekly_pace");
  assert.equal(wp.length, 1);
  assert.equal(wp[0].dedupeKey, "wkpace:2026-12-07T00:00:00.000Z");
  assert.match(wp[0].message, /213%/); // 0.8 / 0.375
  // run-out: remaining 0.2 at 0.8/0.375 per week = 0.09375 weeks (~15.75h) -> 2026-12-03 UTC
  assert.match(wp[0].message, /Thu, Dec 3/);

  // light weekly usage: no alerts
  assert.deepEqual(kinds(evaluateAlerts(null, snap(now, 0, { weekly: 100 }), cfg(), new Date(now))), []);
});

test("weekly pace is not judged in the first 15% of the week", () => {
  const now = "2026-11-30T12:00:00Z"; // ~7% through the week
  const alerts = evaluateAlerts(null, snap(now, 0, { started: "2026-11-30T10:00:00Z", weekly: 100 }), cfg(), new Date(now));
  assert.equal(byKind(alerts, "weekly_pace").length, 0);
});

test("disabled toggles and empty thresholds suppress every alert", () => {
  const off = cfg((s) => {
    s.alerts.thresholds = [];
    s.alerts.weeklyThresholds = [];
    s.alerts.resetNotice = false;
    s.alerts.useItOrLoseIt = false;
    s.alerts.paceWarning = false;
    s.alerts.weeklyPaceWarning = false;
  });
  const prev = snap("2026-12-02T12:50:00Z", 40, { started: "2026-12-02T08:00:00Z" });
  const now = "2026-12-02T17:40:00Z";
  assert.deepEqual(evaluateAlerts(prev, snap(now, 92, { weekly: 450 }), off, new Date(now)), []);
});

test("inQuietHours handles ranges that wrap midnight in a non-UTC timezone", () => {
  const s = cfg((x) => {
    x.timezone = "America/New_York";
    x.alerts.quietHours = { enabled: true, startHour: 22, endHour: 8 };
  });
  assert.equal(inQuietHours(s, new Date("2026-12-02T03:30:00Z")), true); // 22:30 EST
  assert.equal(inQuietHours(s, new Date("2026-12-02T08:00:00Z")), true); // 03:00
  assert.equal(inQuietHours(s, new Date("2026-12-02T12:59:00Z")), true); // 07:59
  assert.equal(inQuietHours(s, new Date("2026-12-02T13:00:00Z")), false); // 08:00 (end exclusive)
  assert.equal(inQuietHours(s, new Date("2026-12-02T02:59:00Z")), false); // 21:59
  assert.equal(inQuietHours(s, new Date("2026-12-03T03:00:00Z")), true); // 22:00 (start inclusive)
  // Would be quiet in UTC (23:00Z) but it is 18:00 in New York
  assert.equal(inQuietHours(s, new Date("2026-12-02T23:00:00Z")), false);
});

test("inQuietHours with a same-day range, disabled, and equal start/end", () => {
  const s = cfg((x) => {
    x.timezone = "Asia/Kolkata";
    x.alerts.quietHours = { enabled: true, startHour: 13, endHour: 15 };
  });
  assert.equal(inQuietHours(s, new Date("2026-12-02T08:00:00Z")), true); // 13:30 IST
  assert.equal(inQuietHours(s, new Date("2026-12-02T09:30:00Z")), false); // 15:00 IST
  assert.equal(inQuietHours(s, new Date("2026-12-02T07:00:00Z")), false); // 12:30 IST
  s.alerts.quietHours.enabled = false;
  assert.equal(inQuietHours(s, new Date("2026-12-02T08:00:00Z")), false);
  s.alerts.quietHours = { enabled: true, startHour: 5, endHour: 5 };
  assert.equal(inQuietHours(s, new Date("2026-12-02T00:00:00Z")), false);
});
