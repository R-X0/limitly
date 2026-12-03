/**
 * Lookback analytics over stored usage snapshots: completed windows, how much
 * capacity went unused, lockouts, a weekday x hour activity heatmap, the
 * weekly trend, model mix and a workday suggestion for the autopilot.
 */
import type { Settings } from "./settings";
import type { UsageSnapshot, WindowStat } from "./types";
import { planWindows } from "./planner";
import { addDays, fmtClock, zonedParts } from "./timezone";

export interface SnapshotPoint {
  fetchedAt: string;
  snapshot: UsageSnapshot;
}

export interface WindowSummary {
  startedAt: string;
  resetsAt: string;
  /** Local date (account timezone) the window opened. */
  date: string;
  peakUsed: number;
  limit: number | null;
  peakPct: number | null;
  completed: boolean;
  lockedOut: boolean;
  perModel: Array<{ model: string; count: number }>;
}

export interface DailyStat {
  date: string;
  windows: number;
  avgPeakPct: number | null;
  lockouts: number;
}

export interface WorkdaySuggestion {
  startHour: number;
  endHour: number;
  days: number[];
  /** Number of active days the suggestion is based on. */
  basedOnDays: number;
}

export interface HistoryReport {
  days: number;
  timezone: string;
  generatedAt: string;
  summary: {
    windows: number;
    completedWindows: number;
    activeDays: number;
    windowsPerActiveDay: number | null;
    /** Mean peak utilization of completed windows (0..1). */
    avgUtilization: number | null;
    /** Share of completed-window capacity that expired unused (0..1). */
    unusedShare: number | null;
    lockouts: number;
    /** Extra fresh windows per workday the autopilot plan adds (0.5 = +50%). */
    autopilotGain: number;
  };
  daily: DailyStat[];
  /**
   * heatmap[weekday][hour] = share of a 5-hour window consumed in that hour on
   * a typical such weekday (summed usage / number of that weekday in range).
   */
  heatmap: number[][];
  weeklyTrend: Array<{ at: string; pct: number }>;
  modelMix: Array<{ model: string; count: number; share: number }>;
  windows: WindowSummary[];
  suggestion: WorkdaySuggestion | null;
}

const LOCKOUT_PCT = 0.98;

export function buildHistory(
  points: SnapshotPoint[],
  settings: Settings,
  days: number,
  now: Date = new Date()
): HistoryReport {
  const tz = settings.timezone;
  const sinceMs = now.getTime() - days * 86_400_000;
  const sorted = [...points].sort((a, b) => Date.parse(a.fetchedAt) - Date.parse(b.fetchedAt));

  // ---- windows: merge every observation of each window (current + recent) ----
  const byStart = new Map<string, { w: WindowStat; peakUsed: number; peakPct: number | null; limit: number | null }>();
  const observe = (w: WindowStat | null) => {
    if (!w || Date.parse(w.startedAt) < sinceMs) return;
    const cur = byStart.get(w.startedAt);
    if (!cur) {
      byStart.set(w.startedAt, { w, peakUsed: w.used, peakPct: w.pct, limit: w.limit });
      return;
    }
    if (w.used >= cur.peakUsed) {
      cur.peakUsed = w.used;
      if (w.perModel.length) cur.w = w;
    }
    if (w.pct !== null) cur.peakPct = Math.max(cur.peakPct ?? 0, w.pct);
    if (w.limit !== null) cur.limit = w.limit;
  };
  for (const p of sorted) {
    observe(p.snapshot.fiveHour);
    for (const w of p.snapshot.recentWindows ?? []) observe(w);
  }

  const windows: WindowSummary[] = [...byStart.values()]
    .map(({ w, peakUsed, peakPct, limit }) => {
      const completed = Date.parse(w.resetsAt) <= now.getTime();
      return {
        startedAt: w.startedAt,
        resetsAt: w.resetsAt,
        date: zonedParts(new Date(w.startedAt), tz).date,
        peakUsed,
        limit,
        peakPct,
        completed,
        lockedOut: peakPct !== null && peakPct >= LOCKOUT_PCT,
        perModel: w.perModel,
      };
    })
    .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));

  const completed = windows.filter((w) => w.completed);
  const withPct = completed.filter((w) => w.peakPct !== null);
  const avgUtilization = withPct.length ? withPct.reduce((s, w) => s + (w.peakPct ?? 0), 0) / withPct.length : null;
  const activeDates = new Set(windows.map((w) => w.date));

  // ---- daily ----
  const today = zonedParts(now, tz).date;
  const daily: DailyStat[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const date = addDays(today, -i);
    const ws = windows.filter((w) => w.date === date);
    const pcts = ws.map((w) => w.peakPct).filter((x): x is number => x !== null);
    daily.push({
      date,
      windows: ws.length,
      avgPeakPct: pcts.length ? pcts.reduce((a, b) => a + b, 0) / pcts.length : null,
      lockouts: ws.filter((w) => w.lockedOut).length,
    });
  }

  // ---- heatmap: usage growth between consecutive polls, by local weekday/hour ----
  const heatmap = Array.from({ length: 7 }, () => new Array<number>(24).fill(0));
  for (let i = 1; i < sorted.length; i++) {
    const at = Date.parse(sorted[i].fetchedAt);
    if (at < sinceMs) continue;
    const a = sorted[i - 1].snapshot.fiveHour;
    const b = sorted[i].snapshot.fiveHour;
    if (!b) continue;
    const delta = a && a.startedAt === b.startedAt ? b.used - a.used : b.used;
    if (delta <= 0) continue;
    const z = zonedParts(new Date(at), tz);
    heatmap[z.weekday][z.hour] += b.limit ? delta / b.limit : delta / 100;
  }

  // Average over the number of times each weekday occurs in the range.
  const weekdayCount = new Array<number>(7).fill(0);
  for (let i = 0; i < days; i++) weekdayCount[zonedParts(new Date(now.getTime() - i * 86_400_000), tz).weekday]++;
  for (let d = 0; d < 7; d++) {
    if (weekdayCount[d] > 0) heatmap[d] = heatmap[d].map((v) => v / weekdayCount[d]);
  }

  // ---- weekly trend: one point per hour ----
  const weeklyTrend: Array<{ at: string; pct: number }> = [];
  let lastHour = "";
  for (const p of sorted) {
    if (Date.parse(p.fetchedAt) < sinceMs || p.snapshot.weekly.pct === null) continue;
    const hourKey = p.fetchedAt.slice(0, 13);
    if (hourKey === lastHour) weeklyTrend[weeklyTrend.length - 1] = { at: p.fetchedAt, pct: p.snapshot.weekly.pct };
    else weeklyTrend.push({ at: p.fetchedAt, pct: p.snapshot.weekly.pct });
    lastHour = hourKey;
  }

  // ---- model mix ----
  const mix = new Map<string, number>();
  for (const w of windows) for (const m of w.perModel) mix.set(m.model, (mix.get(m.model) ?? 0) + m.count);
  const mixTotal = [...mix.values()].reduce((a, b) => a + b, 0);
  const modelMix = [...mix.entries()]
    .map(([model, count]) => ({ model, count, share: mixTotal ? count / mixTotal : 0 }))
    .sort((a, b) => b.count - a.count);

  return {
    days,
    timezone: tz,
    generatedAt: now.toISOString(),
    summary: {
      windows: windows.length,
      completedWindows: completed.length,
      activeDays: activeDates.size,
      windowsPerActiveDay: activeDates.size ? windows.length / activeDates.size : null,
      avgUtilization,
      unusedShare: avgUtilization === null ? null : 1 - avgUtilization,
      lockouts: windows.filter((w) => w.lockedOut).length,
      autopilotGain: planWindows(settings.workday, settings.autopilot.leadMinutes).capacityGain,
    },
    daily,
    heatmap,
    weeklyTrend,
    modelMix,
    windows,
    suggestion: suggestWorkday(heatmap, activeDates.size),
  };
}

/**
 * Infer working hours/days from the activity heatmap: hours carrying at least
 * 15% of the busiest hour's activity, and weekdays with at least 15% of the
 * busiest weekday's. Needs 3+ active days to say anything.
 */
export function suggestWorkday(heatmap: number[][], activeDays: number): WorkdaySuggestion | null {
  if (activeDays < 3) return null;
  const hourTotals = Array.from({ length: 24 }, (_, h) => heatmap.reduce((s, row) => s + row[h], 0));
  const dayTotals = heatmap.map((row) => row.reduce((a, b) => a + b, 0));
  const maxHour = Math.max(...hourTotals);
  const maxDay = Math.max(...dayTotals);
  if (maxHour <= 0) return null;
  const activeHours = hourTotals.map((v, h) => (v >= maxHour * 0.15 ? h : -1)).filter((h) => h >= 0);
  const days = dayTotals.map((v, d) => (v >= maxDay * 0.15 ? d : -1)).filter((d) => d >= 0);
  const startHour = activeHours[0];
  const endHour = Math.min(24, activeHours[activeHours.length - 1] + 1);
  if (endHour <= startHour) return null;
  return { startHour, endHour, days, basedOnDays: activeDays };
}

function csvCell(v: string | number | null): string {
  if (v === null) return "";
  const s = String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** CSV of every window in the report (one row per 5-hour window). */
export function windowsToCsv(report: HistoryReport): string {
  const tz = report.timezone;
  const header = ["date", "opened", "reset", "used", "limit", "peak_pct", "completed", "locked_out", "models"];
  const rows = report.windows.map((w) => [
    w.date,
    fmtClock(w.startedAt, tz),
    fmtClock(w.resetsAt, tz),
    w.peakUsed,
    w.limit,
    w.peakPct === null ? null : Math.round(w.peakPct * 1000) / 10,
    w.completed ? "yes" : "no",
    w.lockedOut ? "yes" : "no",
    w.perModel.map((m) => `${m.model}:${m.count}`).join(" "),
  ]);
  return [header, ...rows].map((r) => r.map((c) => csvCell(c as string | number | null)).join(",")).join("\n") + "\n";
}
