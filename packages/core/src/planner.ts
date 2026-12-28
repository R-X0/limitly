/**
 * Autopilot window planner.
 *
 * Claude's 5-hour window starts on your first request and resets 5 hours
 * later. Left alone, the clock starts whenever you happen to send the first
 * prompt, so a 9-hour workday typically gets two windows (and often a
 * lockout in the first). Opening the first window *before* the workday makes
 * resets land mid-day, so the same workday spans three fresh windows.
 *
 * `planWindows` finds the lead time that maximizes the number of windows
 * overlapping the workday, while keeping every window useful (at least
 * MIN_USEFUL_MINUTES of working time) and balancing the first and last
 * window. `dueSlot` decides, once a minute, whether a planned start is due.
 */
import type { Settings } from "./settings";
import { addDays, fmtMinuteOfDay, weekdayOf, zonedParts, zonedTimeToUtc } from "./timezone";

export const WINDOW_MINUTES = 300;
export const MIN_USEFUL_MINUTES = 60;
/** A planned start fires if the scheduler sees it within this many minutes. */
export const SLOT_GRACE_MINUTES = 15;

export interface PlannedWindow {
  /** Local minute-of-day the window opens (may be before the workday). */
  start: number;
  end: number;
  /** Minutes of this window that fall inside the workday. */
  workMinutes: number;
}

export interface WindowPlan {
  leadMinutes: number;
  windows: PlannedWindow[];
  /** Windows overlapping the workday with this plan. */
  windowsInWorkday: number;
  /** Windows a workday gets when the clock starts at the first prompt. */
  baselineWindows: number;
  /** Fresh-window capacity gained vs. the baseline, as a fraction (0.5 = +50%). */
  capacityGain: number;
}

function windowsFor(startMin: number, endMin: number, lead: number): PlannedWindow[] {
  const out: PlannedWindow[] = [];
  for (let s = startMin - lead; s < endMin; s += WINDOW_MINUTES) {
    const e = s + WINDOW_MINUTES;
    out.push({ start: s, end: e, workMinutes: Math.max(0, Math.min(e, endMin) - Math.max(s, startMin)) });
  }
  return out;
}

/**
 * Plan window starts for a workday. `leadMinutes` null = optimize.
 * Scoring: most windows (each with >= MIN_USEFUL_MINUTES of work), then the
 * largest minimum work time across windows (balanced), then the smallest lead.
 */
export function planWindows(workday: Settings["workday"], leadMinutes: number | null = null): WindowPlan {
  const startMin = workday.startHour * 60;
  const endMin = workday.endHour * 60;
  const baseline = windowsFor(startMin, endMin, 0).length;

  const maxLead = Math.min(WINDOW_MINUTES - MIN_USEFUL_MINUTES, startMin); // never plan before midnight
  const candidates =
    leadMinutes !== null
      ? [Math.min(leadMinutes, startMin)]
      : Array.from({ length: Math.floor(maxLead / 15) + 1 }, (_, i) => i * 15);

  let best: { lead: number; windows: PlannedWindow[]; count: number; minWork: number } | null = null;
  for (const lead of candidates) {
    const windows = windowsFor(startMin, endMin, lead);
    const useful = windows.every((w) => w.workMinutes >= MIN_USEFUL_MINUTES);
    if (!useful && leadMinutes === null) continue;
    const count = windows.length;
    const minWork = Math.min(...windows.map((w) => w.workMinutes));
    if (
      !best ||
      count > best.count ||
      (count === best.count && minWork > best.minWork) ||
      (count === best.count && minWork === best.minWork && lead < best.lead)
    ) {
      best = { lead, windows, count, minWork };
    }
  }
  if (!best) best = { lead: 0, windows: windowsFor(startMin, endMin, 0), count: baseline, minWork: 0 };
  return {
    leadMinutes: best.lead,
    windows: best.windows,
    windowsInWorkday: best.count,
    baselineWindows: baseline,
    capacityGain: baseline > 0 ? (best.count - baseline) / baseline : 0,
  };
}

export interface Slot {
  /** Unique per account per day per start time, e.g. "2026-12-02@06:00". */
  key: string;
  scheduledFor: string; // ISO
  /** Index of the window in the day's plan (0 = first). */
  index: number;
}

/** Local start minutes the autopilot (or fixed schedule) wants on a given local date. */
export function slotsForDate(settings: Settings, dateStr: string): number[] {
  const a = settings.autopilot;
  if (a.mode === "fixed") return [a.fixedHour * 60];
  if (a.mode !== "autopilot") return [];
  if (!settings.workday.days.includes(weekdayOf(dateStr))) return [];
  const plan = planWindows(settings.workday, a.leadMinutes);
  const starts = plan.windows.map((w) => w.start);
  return a.keepChain ? starts : starts.slice(0, 1);
}

/** The planned start that is due at `now`, if any (ignores already-fired keys). */
export function dueSlot(settings: Settings, now: Date, firedKeys: Set<string>): Slot | null {
  // Compare instants, not local wall-clock minutes: a planned time that falls
  // in a DST spring-forward gap still resolves to a real instant and fires.
  const p = zonedParts(now, settings.timezone);
  const nowMs = now.getTime();
  for (const date of [p.date, addDays(p.date, -1)]) {
    const starts = slotsForDate(settings, date);
    for (let i = 0; i < starts.length; i++) {
      const at = zonedTimeToUtc(date, starts[i], settings.timezone).getTime();
      if (nowMs >= at && nowMs < at + SLOT_GRACE_MINUTES * 60_000) {
        const key = `${date}@${fmtMinuteOfDay(starts[i])}`;
        if (firedKeys.has(key)) continue;
        return { key, index: i, scheduledFor: new Date(at).toISOString() };
      }
    }
  }
  return null;
}

/** Upcoming planned starts after `now` (for the dashboard), soonest first. */
export function upcomingSlots(settings: Settings, now: Date, limit = 5): Slot[] {
  const today = zonedParts(now, settings.timezone).date;
  const out: Slot[] = [];
  for (let d = 0; d < 8 && out.length < limit; d++) {
    const date = addDays(today, d);
    slotsForDate(settings, date).forEach((s, i) => {
      const at = zonedTimeToUtc(date, s, settings.timezone);
      if (at.getTime() > now.getTime() && out.length < limit) {
        out.push({ key: `${date}@${fmtMinuteOfDay(s)}`, index: i, scheduledFor: at.toISOString() });
      }
    });
  }
  return out;
}

export type SlotDecision = { action: "fire" } | { action: "skip"; reason: string };

/**
 * Whether to actually send the window-start request for a due slot. A ping
 * during an already-running window would not start a new one, so skip it.
 */
export function decideSlot(activeWindowResetsAt: string | null, now: Date): SlotDecision {
  if (activeWindowResetsAt) {
    const resetsMs = Date.parse(activeWindowResetsAt);
    if (Number.isFinite(resetsMs) && resetsMs - now.getTime() > 2 * 60_000) {
      return { action: "skip", reason: "a window is already running" };
    }
  }
  return { action: "fire" };
}
