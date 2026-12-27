/**
 * Per-seat intelligence for the team dashboard: rule-based advice from a
 * usage snapshot (+ poll health), and task categorization from model names.
 * Pure functions — no I/O, unit-tested.
 */
import type { UsageSnapshot } from "./types";

export interface SeatAdvice {
  /** info | good | amber | bad */
  level: "info" | "good" | "amber" | "bad";
  code: string;
  text: string;
}

/** Rough task category for a model id — the team page's auto-categorization. */
export function modelCategory(model: string): string {
  const m = model.toLowerCase();
  if (m.includes("haiku")) return "light tasks";
  if (m.includes("opus")) return "deep reasoning";
  if (m.includes("sonnet")) return "coding & general";
  if (m.includes("fable")) return "long-context";
  return "other";
}

export function seatAdvice(opts: {
  snapshot: UsageSnapshot | null;
  lastErrorKind?: string | null;
  now?: Date;
}): SeatAdvice[] {
  const { snapshot: s, lastErrorKind } = opts;
  const now = opts.now ?? new Date();
  const out: SeatAdvice[] = [];
  if (lastErrorKind === "auth") out.push({ level: "bad", code: "auth", text: "Token auth failing — reconnect this seat" });
  else if (lastErrorKind) out.push({ level: "amber", code: "poll-error", text: "Usage polling erroring (transient?)" });
  if (!s) {
    out.push({ level: "info", code: "no-data", text: "No usage data yet" });
    return out;
  }
  const fivePct = s.fiveHour?.pct ?? null;
  const weekPct = s.weekly.pct;
  if (weekPct !== null && weekPct >= 0.85) out.push({ level: "bad", code: "weekly-cap", text: "Weekly cap nearly exhausted — expect slowdowns" });
  if (fivePct !== null && fivePct >= 0.9) out.push({ level: "amber", code: "window-full", text: "5h window nearly full" });
  if (s.useItOrLoseIt) out.push({ level: "amber", code: "use-it-or-lose-it", text: "Window resets soon with quota left — use it now" });
  if (s.burnRateEta) {
    const etaMs = Date.parse(s.burnRateEta) - now.getTime();
    if (etaMs > 0 && etaMs <= 2 * 3600_000) out.push({ level: "amber", code: "burning-fast", text: "Burning fast — window empties within ~2h" });
  }
  // Idle seat: nothing in the current window and a light week = spare capacity.
  if (s.fiveHour && s.fiveHour.used === 0 && (weekPct === null || weekPct < 0.2)) {
    out.push({ level: "good", code: "idle", text: "Idle — full 5h window available" });
  }
  if (out.length === 0) out.push({ level: "info", code: "normal", text: "Normal usage" });
  return out;
}
