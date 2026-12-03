/**
 * Alert rules. Pure: compare the previous and next snapshot under the
 * account's settings and return alerts with dedupe keys. The store inserts
 * each key at most once, so re-polling never repeats an alert.
 */
import type { Settings } from "./settings";
import type { UsageSnapshot } from "./types";
import { fmtClock, zonedParts } from "./timezone";

export type AlertKind =
  | "threshold"
  | "weekly_threshold"
  | "quota_reset"
  | "use_it_or_lose_it"
  | "pace"
  | "weekly_pace";

export interface Alert {
  kind: AlertKind;
  dedupeKey: string;
  message: string;
}

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/** "Mon, Nov 30" in the account's timezone. */
function fmtDay(iso: string | number, tz: string): string {
  return new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short", month: "short", day: "numeric" }).format(new Date(iso));
}

function fmtDur(minutes: number): string {
  const m = Math.max(0, Math.round(minutes));
  const h = Math.floor(m / 60);
  return h > 0 ? `${h}h ${m % 60}m` : `${m}m`;
}

/**
 * Unused share of a window in percent, computed from whole units when the
 * limit is known so 90/100 used is exactly 10 (not 9.999999999999998).
 */
export function headroomPercent(w: { used: number; limit: number | null; pct: number | null }): number {
  if (w.limit !== null && w.limit > 0) return ((w.limit - w.used) * 100) / w.limit;
  return Math.round((1 - (w.pct ?? 0)) * 1e6) / 1e4;
}

/** Highest threshold (percent) reached by `pct` (0..1), or null. */
export function highestThreshold(pct: number | null, thresholds: number[]): number | null {
  if (pct === null) return null;
  const hit = thresholds.filter((t) => pct * 100 >= t);
  return hit.length ? Math.max(...hit) : null;
}

/** True when local time in `tz` falls inside the quiet-hours range (wraps midnight). */
export function inQuietHours(settings: Settings, now: Date): boolean {
  const q = settings.alerts.quietHours;
  if (!q.enabled || q.startHour === q.endHour) return false;
  const h = zonedParts(now, settings.timezone).hour;
  return q.startHour < q.endHour ? h >= q.startHour && h < q.endHour : h >= q.startHour || h < q.endHour;
}

export function evaluateAlerts(
  prev: UsageSnapshot | null,
  next: UsageSnapshot,
  settings: Settings,
  now: Date = new Date()
): Alert[] {
  const out: Alert[] = [];
  const al = settings.alerts;
  const tz = settings.timezone;
  const w = next.fiveHour;
  const windowActive = w !== null && Date.parse(w.resetsAt) > now.getTime();

  // Quota reset: a new window started and the previous one had usage.
  if (al.resetNotice && prev?.fiveHour && w && prev.fiveHour.startedAt !== w.startedAt && prev.fiveHour.used > 0) {
    out.push({
      kind: "quota_reset",
      dedupeKey: `reset:${w.startedAt}`,
      message: `Your 5-hour quota reset. A fresh window is open until ${fmtClock(w.resetsAt, tz)}.`,
    });
  }

  if (w && windowActive) {
    const t = highestThreshold(w.pct, al.thresholds);
    if (t !== null) {
      out.push({
        kind: "threshold",
        dedupeKey: `t${t}:${w.startedAt}`,
        message: `You've used ${Math.round((w.pct ?? 0) * 100)}% of your 5-hour window. It resets at ${fmtClock(w.resetsAt, tz)}.`,
      });
    }

    if (al.useItOrLoseIt && w.pct !== null) {
      const headroom = 1 - w.pct;
      if (w.minutesToReset > 0 && w.minutesToReset <= al.useItLeadMinutes && headroomPercent(w) >= al.minHeadroomPct) {
        out.push({
          kind: "use_it_or_lose_it",
          dedupeKey: `uioli:${w.startedAt}`,
          message: `Use it or lose it: ${Math.round(headroom * 100)}% of this window expires in ${fmtDur(w.minutesToReset)}. Queue up a big task now.`,
        });
      }
    }

    if (al.paceWarning && next.burnRateEta && (w.pct ?? 0) < 1) {
      const etaMs = Date.parse(next.burnRateEta);
      const resetMs = Date.parse(w.resetsAt);
      const early = (resetMs - etaMs) / 60000;
      if (early >= 15) {
        out.push({
          kind: "pace",
          dedupeKey: `pace:${w.startedAt}`,
          message: `At this pace you'll hit the 5-hour limit around ${fmtClock(next.burnRateEta, tz)}, ${fmtDur(early)} before it resets. Switch lighter work to Sonnet or Haiku to stretch it.`,
        });
      }
    }
  }

  const wk = next.weekly;
  if (wk.pct !== null && wk.resetsAt) {
    const t = highestThreshold(wk.pct, al.weeklyThresholds);
    if (t !== null) {
      out.push({
        kind: "weekly_threshold",
        dedupeKey: `wk${t}:${wk.resetsAt}`,
        message: `You've used ${Math.round(wk.pct * 100)}% of your weekly limit. It resets ${fmtDay(wk.resetsAt, tz)} at ${fmtClock(wk.resetsAt, tz)}.`,
      });
    }
    if (al.weeklyPaceWarning && wk.pct < 1) {
      const resetMs = Date.parse(wk.resetsAt);
      const elapsed = (now.getTime() - (resetMs - WEEK_MS)) / WEEK_MS;
      if (elapsed >= 0.15 && elapsed < 1) {
        const projected = wk.pct / elapsed;
        if (projected > 1.05) {
          const runOutMs = now.getTime() + ((1 - wk.pct) / (wk.pct / elapsed)) * WEEK_MS;
          out.push({
            kind: "weekly_pace",
            dedupeKey: `wkpace:${wk.resetsAt}`,
            message: `Weekly pace: you're on track to use ${Math.round(projected * 100)}% of your weekly limit and run out around ${fmtDay(runOutMs, tz)}. Ease off Opus to make it to the reset.`,
          });
        }
      }
    }
  }
  return out;
}
