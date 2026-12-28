import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_SETTINGS } from "../src/settings.js";
import type { Settings } from "../src/settings.js";
import { buildHistory, suggestWorkday, windowsToCsv } from "../src/analytics.js";
import type { HistoryReport, SnapshotPoint } from "../src/analytics.js";
import { parseUsage } from "../src/usage.js";
import type { UsageWindow } from "../src/types.js";

const NOW = new Date("2026-12-02T15:00:00Z"); // Wednesday
const W1 = "2026-12-01T08:00:00Z"; // Tuesday, completed at 13:00Z
const W2 = "2026-12-02T13:00:00Z"; // current, resets 18:00Z
const WEEK = "2026-11-30T00:00:00Z";

function point(at: string, windows: UsageWindow[], weekly?: number): SnapshotPoint {
  return {
    fetchedAt: new Date(at).toISOString(),
    snapshot: parseUsage(
      {
        five_hour_windows: windows,
        weekly: weekly === undefined ? undefined : { current: { started_at: WEEK, count: weekly, limit: 1000 } },
      },
      new Date(at)
    ),
  };
}

function cfg(tz = "UTC"): Settings {
  const s = structuredClone(DEFAULT_SETTINGS);
  s.timezone = tz;
  return s;
}

/** Two windows: W1 peaks at 99% (seen only via recentWindows at the end), W2 is current at 40%. */
function fixture(): SnapshotPoint[] {
  return [
    // deliberately out of order: buildHistory must sort
    point("2026-12-02T14:30:00Z", [
      { started_at: W2, count: 40, limit: 100, models: { "claude-sonnet": 40 } },
      { started_at: W1, count: 99, limit: 100, models: { "claude-opus": 60, "claude-sonnet": 39 } },
    ], 300),
    point("2026-12-01T09:00:00Z", [{ started_at: W1, count: 20, limit: 100, models: { "claude-opus": 20 } }], 100),
    point("2026-12-01T12:00:00Z", [{ started_at: W1, count: 90, limit: 100, models: { "claude-opus": 60, "claude-sonnet": 30 } }], 200),
    point("2026-12-02T14:00:00Z", [{ started_at: W2, count: 30, limit: 100, models: { "claude-sonnet": 30 } }], 250),
    point("2026-12-02T14:10:00Z", [{ started_at: W2, count: 35, limit: 100, models: { "claude-sonnet": 35 } }], 260),
    // a window older than the lookback is ignored
    point("2026-11-20T10:00:00Z", [{ started_at: "2026-11-20T09:00:00Z", count: 100, limit: 100 }]),
  ];
}

const close = (a: number, b: number, msg?: string) => assert.ok(Math.abs(a - b) < 1e-9, msg ?? `${a} != ${b}`);

test("buildHistory merges observations of the same window and takes the peak", () => {
  const r = buildHistory(fixture(), cfg(), 7, NOW);
  assert.deepEqual(r.windows.map((w) => w.startedAt), [W2, W1]); // newest first
  const [w2, w1] = r.windows;
  assert.equal(w1.peakUsed, 99);
  close(w1.peakPct!, 0.99);
  assert.equal(w1.completed, true);
  assert.equal(w1.lockedOut, true);
  assert.equal(w1.date, "2026-12-01");
  assert.deepEqual(w1.perModel, [{ model: "claude-opus", count: 60 }, { model: "claude-sonnet", count: 39 }]);
  assert.equal(w2.peakUsed, 40);
  assert.equal(w2.completed, false);
  assert.equal(w2.lockedOut, false);
  assert.equal(w2.resetsAt, "2026-12-02T18:00:00.000Z");
});

test("buildHistory summary: completed windows, lockouts at >= 98%, utilization", () => {
  const r = buildHistory(fixture(), cfg(), 7, NOW);
  assert.equal(r.summary.windows, 2);
  assert.equal(r.summary.completedWindows, 1);
  assert.equal(r.summary.activeDays, 2);
  assert.equal(r.summary.windowsPerActiveDay, 1);
  close(r.summary.avgUtilization!, 0.99); // only completed windows count
  close(r.summary.unusedShare!, 0.01);
  assert.equal(r.summary.lockouts, 1);
  assert.equal(r.summary.autopilotGain, 0.5);
  assert.equal(r.days, 7);
  assert.equal(r.timezone, "UTC");
  assert.equal(r.generatedAt, NOW.toISOString());
});

test("lockout threshold is 98%", () => {
  const mk = (count: number) =>
    buildHistory([point("2026-12-02T09:00:00Z", [{ started_at: "2026-12-02T05:00:00Z", count, limit: 100 }])], cfg(), 7, NOW)
      .windows[0].lockedOut;
  assert.equal(mk(97), false);
  assert.equal(mk(98), true);
  assert.equal(mk(100), true);
});

test("buildHistory daily buckets: one per day, oldest first, ending today", () => {
  const r = buildHistory(fixture(), cfg(), 7, NOW);
  assert.equal(r.daily.length, 7);
  assert.equal(r.daily[0].date, "2026-11-26");
  assert.equal(r.daily[6].date, "2026-12-02");
  const tue = r.daily.find((d) => d.date === "2026-12-01")!;
  assert.equal(tue.windows, 1);
  assert.equal(tue.lockouts, 1);
  close(tue.avgPeakPct!, 0.99);
  const wed = r.daily[6];
  assert.equal(wed.windows, 1);
  close(wed.avgPeakPct!, 0.4);
  assert.equal(r.daily[0].windows, 0);
  assert.equal(r.daily[0].avgPeakPct, null);
  assert.equal(buildHistory([], cfg(), 30, NOW).daily.length, 30);
});

test("buildHistory heatmap attributes usage growth between snapshots to local weekday/hour", () => {
  const r = buildHistory(fixture(), cfg(), 7, NOW);
  assert.equal(r.heatmap.length, 7);
  assert.ok(r.heatmap.every((row) => row.length === 24));
  close(r.heatmap[2][12], 0.7); // Tue: 20 -> 90 in W1, seen at 12:00Z
  close(r.heatmap[3][14], 0.4); // Wed: new window W2 at 30, then +5, then +5
  const total = r.heatmap.flat().reduce((a, b) => a + b, 0);
  close(r.heatmap[2][9], 0.2); // 12-01 09:00Z: first in-range poll of W1 (prior poll was another window)
  close(total, 1.3);
});

test("heatmap and window dates follow the account timezone (Kolkata +5:30)", () => {
  const r = buildHistory(fixture(), cfg("Asia/Kolkata"), 7, NOW);
  close(r.heatmap[2][17], 0.7); // 12:00Z = 17:30 IST Tuesday
  close(r.heatmap[3][19], 0.35); // 14:00Z, 14:10Z = 19:30, 19:40 IST Wednesday
  close(r.heatmap[3][20], 0.05); // 14:30Z = 20:00 IST
  assert.equal(r.heatmap[2][12], 0);

  const late = buildHistory(
    [point("2026-12-01T21:00:00Z", [{ started_at: "2026-12-01T20:00:00Z", count: 10, limit: 100 }])],
    cfg("Asia/Kolkata"),
    7,
    NOW
  );
  assert.equal(late.windows[0].date, "2026-12-02"); // 01:30 IST
  assert.equal(late.daily[6].date, "2026-12-02");
});

test("weeklyTrend keeps one point per hour (the latest)", () => {
  const r = buildHistory(fixture(), cfg(), 7, NOW);
  assert.deepEqual(
    r.weeklyTrend.map((p) => p.at),
    ["2026-12-01T09:00:00.000Z", "2026-12-01T12:00:00.000Z", "2026-12-02T14:30:00.000Z"]
  );
  close(r.weeklyTrend[2].pct, 0.3);
});

test("modelMix shares sum to 1 and are sorted by count", () => {
  const r = buildHistory(fixture(), cfg(), 7, NOW);
  assert.deepEqual(r.modelMix.map((m) => [m.model, m.count]), [["claude-sonnet", 79], ["claude-opus", 60]]);
  close(r.modelMix.reduce((s, m) => s + m.share, 0), 1);
  assert.deepEqual(buildHistory([], cfg(), 7, NOW).modelMix, []);
});

test("suggestion is null with fewer than 3 active days", () => {
  assert.equal(buildHistory(fixture(), cfg(), 7, NOW).suggestion, null);
});

test("buildHistory on no data", () => {
  const r = buildHistory([], cfg(), 7, NOW);
  assert.equal(r.summary.windows, 0);
  assert.equal(r.summary.avgUtilization, null);
  assert.equal(r.summary.unusedShare, null);
  assert.equal(r.summary.windowsPerActiveDay, null);
  assert.equal(r.suggestion, null);
});

test("suggestWorkday infers hours and days from the heatmap", () => {
  const heat = Array.from({ length: 7 }, () => new Array<number>(24).fill(0));
  for (let d = 1; d <= 5; d++) for (let h = 9; h < 18; h++) heat[d][h] = 1;
  heat[6][3] = 0.01; // noise below 15% of the busiest hour/day
  assert.deepEqual(suggestWorkday(heat, 5), { startHour: 9, endHour: 18, days: [1, 2, 3, 4, 5], basedOnDays: 5 });
  assert.equal(suggestWorkday(heat, 2), null);
  const empty = Array.from({ length: 7 }, () => new Array<number>(24).fill(0));
  assert.equal(suggestWorkday(empty, 10), null);
  const late = Array.from({ length: 7 }, () => new Array<number>(24).fill(0));
  late[2][23] = 1;
  assert.deepEqual(suggestWorkday(late, 3), { startHour: 23, endHour: 24, days: [2], basedOnDays: 3 });
});

test("windowsToCsv writes a header and one escaped row per window", () => {
  const r = buildHistory(fixture(), cfg(), 7, NOW);
  const lines = windowsToCsv(r).split("\n");
  assert.equal(lines[0], "date,opened,reset,used,limit,peak_pct,completed,locked_out,models");
  assert.equal(lines.length, 2 + r.windows.length); // header + rows + trailing ""
  assert.equal(lines[lines.length - 1], "");
  assert.equal(lines[1], "2026-12-02,13:00,18:00,40,100,40,no,no,claude-sonnet:40");
  assert.equal(lines[2], "2026-12-01,08:00,13:00,99,100,99,yes,yes,claude-opus:60 claude-sonnet:39");
});

test("windowsToCsv escapes commas, quotes and newlines, and blanks nulls", () => {
  const report = {
    timezone: "UTC",
    windows: [
      {
        startedAt: W1,
        resetsAt: "2026-12-01T13:00:00.000Z",
        date: "2026-12-01",
        peakUsed: 5,
        limit: null,
        peakPct: null,
        completed: true,
        lockedOut: false,
        perModel: [{ model: 'odd,"model"\nx', count: 5 }],
      },
    ],
  } as unknown as HistoryReport;
  const csv = windowsToCsv(report);
  assert.equal(
    csv,
    'date,opened,reset,used,limit,peak_pct,completed,locked_out,models\n2026-12-01,08:00,13:00,5,,,yes,no,"odd,""model""\nx:5"\n'
  );
});

test("heatmap shows a typical week: usage is averaged over how often each weekday occurs", () => {
  // Two Tuesdays in a 14-day range, each with +60% between 12:00 and 12:10 UTC.
  const tue1 = "2026-11-24T12:00:00Z";
  const tue2 = "2026-12-01T12:00:00Z";
  const pts = [
    point("2026-11-24T12:00:00Z", [{ started_at: tue1, count: 10, limit: 100 }]),
    point("2026-11-24T12:10:00Z", [{ started_at: tue1, count: 70, limit: 100 }]),
    point("2026-12-01T12:00:00Z", [{ started_at: tue2, count: 10, limit: 100 }]),
    point("2026-12-01T12:10:00Z", [{ started_at: tue2, count: 70, limit: 100 }]),
  ];
  const r = buildHistory(pts, cfg(), 14, NOW);
  // Sum is 0.6 + 0.6 (+ the 0.1 baseline of the second Tuesday's new window) over 2 Tuesdays.
  close(r.heatmap[2][12], (0.6 + 0.1 + 0.6) / 2);
  assert.ok(r.heatmap[2][12] <= 1, "a typical hour can never exceed one whole window");
});
