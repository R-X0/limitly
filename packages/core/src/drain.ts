/**
 * Drain detector: finds moments where quota disappeared unusually fast, or
 * where a 5-hour window ran out with a lot of capacity never used.
 *
 *  - fast_burn: usage (5-hour or weekly) rose by more than DRAIN_BURN_POINTS
 *    percentage points between two polls at most DRAIN_BURN_WINDOW_MIN apart,
 *    inside the same window. With ~30 s polling a single poll-to-poll step is
 *    tiny, so the current reading is compared against the lowest reading of
 *    the same window in the last 30 minutes. After a burn is flagged, only
 *    readings from that point on count as a baseline, so one sustained burn is
 *    reported once per extra 8 points instead of on every poll.
 *  - expired_unused: a 5-hour window reset while more than DRAIN_UNUSED_PCT
 *    percent of it was still unused (judged from its last reading, since
 *    usage within a window never goes down).
 *
 * detectDrain() is pure (history in, events out). analyzeDrainForAccount()
 * loads the history, runs it and stores new events idempotently: every event
 * is keyed by (account, kind, scope, detected_at), so re-running the analysis
 * on the same readings never creates duplicates.
 */
import type { UsageSnapshot } from "./types";
import type { Store } from "./db";

export type DrainKind = "fast_burn" | "expired_unused";
export type DrainScope = "5h" | "weekly";

export interface DrainEvent {
  kind: DrainKind;
  scope: DrainScope;
  /** Fast burn: time of the reading that completed the jump. Expired: the window's reset time. */
  detectedAt: string;
  /** Usage percent (0-100) at the start of the jump, or used at reset for expired windows. */
  fromPct: number;
  /** Usage percent (0-100) at the end of the jump; 0 for expired windows (the window reset). */
  toPct: number;
  /** Minutes the jump took (fast burn only). */
  minutes: number | null;
  note: string;
}

export interface DrainPoint {
  fetchedAt: string;
  snapshot: UsageSnapshot;
}

export const DRAIN_BURN_POINTS = 8;
export const DRAIN_BURN_WINDOW_MIN = 30;
export const DRAIN_UNUSED_PCT = 15;
/** Two readings belong to the same window when their reset times are this close. */
const SAME_WINDOW_MS = 5 * 60_000;

interface WindowReading {
  pct: number | null;
  resetsAt: string | null;
}

function windowOf(snapshot: UsageSnapshot, scope: DrainScope): WindowReading | null {
  if (scope === "5h") return snapshot.fiveHour ? { pct: snapshot.fiveHour.pct, resetsAt: snapshot.fiveHour.resetsAt } : null;
  return snapshot.weekly ? { pct: snapshot.weekly.pct, resetsAt: snapshot.weekly.resetsAt } : null;
}

function sameWindow(a: string | null, b: string | null): boolean {
  if (a === null || b === null) return a === b;
  const da = Date.parse(a);
  const db = Date.parse(b);
  return Number.isFinite(da) && Number.isFinite(db) && Math.abs(da - db) <= SAME_WINDOW_MS;
}

const round1 = (n: number) => Math.round(n * 10) / 10;
const SCOPE_LABEL: Record<DrainScope, string> = { "5h": "5-hour", weekly: "Weekly" };

/**
 * Drain events completed by the newest reading in `history`.
 *
 * @param history chronological readings; the last one is the reading just
 *   taken. Include at least the last DRAIN_BURN_WINDOW_MIN minutes and the
 *   reading before the newest one.
 * @param lastFastBurnAt per scope, when the most recent fast burn was flagged
 *   (readings before it are not used as a baseline again).
 */
export function detectDrain(
  history: DrainPoint[],
  lastFastBurnAt: Partial<Record<DrainScope, string | null>> = {}
): DrainEvent[] {
  const points = history
    .filter((p) => p?.snapshot && Number.isFinite(Date.parse(p.fetchedAt)))
    .sort((a, b) => Date.parse(a.fetchedAt) - Date.parse(b.fetchedAt));
  if (points.length < 2) return [];
  const curr = points[points.length - 1];
  const currMs = Date.parse(curr.fetchedAt);
  const events: DrainEvent[] = [];

  for (const scope of ["5h", "weekly"] as const) {
    const now = windowOf(curr.snapshot, scope);
    if (!now || now.pct === null) continue;
    // A window whose reset has already passed is stale; it can't be burning.
    if (now.resetsAt !== null && Date.parse(now.resetsAt) <= currMs) continue;
    const sinceMs = Math.max(
      currMs - DRAIN_BURN_WINDOW_MIN * 60_000,
      lastFastBurnAt[scope] ? Date.parse(lastFastBurnAt[scope]!) : -Infinity
    );
    let base: { pct: number; ms: number } | null = null;
    for (const p of points.slice(0, -1)) {
      const ms = Date.parse(p.fetchedAt);
      if (ms < sinceMs || ms >= currMs) continue;
      const w = windowOf(p.snapshot, scope);
      if (!w || w.pct === null || !sameWindow(w.resetsAt, now.resetsAt)) continue;
      // Lowest reading wins; on a tie the later one (the tighter burn).
      if (!base || w.pct <= base.pct) base = { pct: w.pct, ms };
    }
    if (!base) continue;
    // Rounded so float noise (0.38 - 0.30 = 0.08000000000000002) can't turn exactly 8 into "more than 8".
    const jump = Math.round((now.pct - base.pct) * 100 * 1000) / 1000;
    if (jump <= DRAIN_BURN_POINTS) continue;
    const minutes = Math.max(1, Math.round((currMs - base.ms) / 60_000));
    const fromPct = round1(base.pct * 100);
    const toPct = round1(now.pct * 100);
    events.push({
      kind: "fast_burn",
      scope,
      detectedAt: new Date(currMs).toISOString(),
      fromPct,
      toPct,
      minutes,
      note: `${SCOPE_LABEL[scope]} usage jumped from ${Math.round(fromPct)}% to ${Math.round(toPct)}% in ${minutes} min`,
    });
  }

  // Expired unused: the previous reading's 5-hour window has reset by now.
  const prev = points[points.length - 2];
  const last = prev.snapshot.fiveHour;
  if (last && last.pct !== null && Number.isFinite(Date.parse(last.resetsAt)) && Date.parse(last.resetsAt) <= currMs) {
    const usedPct = round1(last.pct * 100);
    // Same rounding as above, so exactly 15% left is not "more than 15%".
    const unused = round1(100 - usedPct);
    if (unused > DRAIN_UNUSED_PCT) {
      events.push({
        kind: "expired_unused",
        scope: "5h",
        detectedAt: new Date(Date.parse(last.resetsAt)).toISOString(),
        fromPct: usedPct,
        toPct: 0,
        minutes: null,
        note: `5-hour window reset at ${Math.round(usedPct)}% used; ${Math.round(unused)}% went unused`,
      });
    }
  }
  return events;
}

/**
 * Run the drain detector for one account against its stored readings and
 * save any new events. Returns the events that were newly stored.
 */
export async function analyzeDrainForAccount(store: Store, accountId: string, now: Date = new Date()): Promise<DrainEvent[]> {
  const since = new Date(now.getTime() - (DRAIN_BURN_WINDOW_MIN + 5) * 60_000).toISOString();
  const history: DrainPoint[] = await store.snapshotsSince(accountId, since);
  if (history.length === 0) return [];
  if (history.length < 2) {
    // Polls were sparse: bring in the reading before this window so a reset
    // that happened during the gap is still caught.
    const before = await store.snapshotBefore(accountId, history[0].fetchedAt);
    if (before) history.unshift(before);
  }
  const lastFastBurnAt = {
    "5h": await store.lastDrainEventAt(accountId, "fast_burn", "5h"),
    weekly: await store.lastDrainEventAt(accountId, "fast_burn", "weekly"),
  };
  const stored: DrainEvent[] = [];
  for (const event of detectDrain(history, lastFastBurnAt)) {
    if (await store.addDrainEvent(accountId, event)) stored.push(event);
  }
  return stored;
}
