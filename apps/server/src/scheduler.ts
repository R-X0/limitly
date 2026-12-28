/**
 * Background schedulers:
 *  1. Usage polling — SMART ADAPTIVE (competitive study: Usage4Claude's
 *     smart refresh + fetch backoff). Each account polls at POLL_MINUTES while
 *     its usage is changing; when usage is unchanged for consecutive rounds
 *     the interval steps down progressively (3x/6x/10x). Failures (429/5xx/
 *     network) back off exponentially 1→30 min (5 min cap for network), and a
 *     server Retry-After is honored. Any usage change snaps back to ACTIVE.
 *  2. Autopilot — every minute, per account, in the account's timezone:
 *     find the planned window start that is due (fixed hour, or the
 *     autopilot's workday plan), skip it when a window is already running,
 *     otherwise send the 1-token start request. Every slot is logged once.
 *     After every successful poll the drain detector analyzes the new reading
 *     (fast burns, windows that expired with capacity unused).
 *  3. Retention — hourly, delete snapshots older than each account's
 *     retention setting.
 */
import type { Store, UsageSnapshot } from "@claude-usage/core";
import {
  startWindow,
  SmartPollPolicy,
  classifyFailure,
  recordFailure,
  recordSuccess,
  shouldPoll,
  BACKOFF_INITIAL,
  dueSlot,
  decideSlot,
} from "@claude-usage/core";
import type { BackoffState } from "@claude-usage/core";
import { runDrainAnalysis } from "./drain.js";
import { syncAccountToFleet, fleetSyncEnabled } from "./fleetSync.js";

interface AccountPollState {
  smart: SmartPollPolicy;
  backoff: BackoffState;
  nextDueMs: number;
}

export function startSchedulers(
  store: Store,
  pollAccount: (store: Store, accountId: string) => Promise<unknown>
): void {
  const baseMinutes = Math.max(1, Number(process.env.POLL_MINUTES ?? 10));
  const baseMs = baseMinutes * 60_000;
  const states = new Map<string, AccountPollState>();

  function stateFor(accountId: string): AccountPollState {
    let s = states.get(accountId);
    if (!s) {
      s = { smart: new SmartPollPolicy(), backoff: BACKOFF_INITIAL, nextDueMs: 0 };
      states.set(accountId, s);
    }
    return s;
  }

  /** Utilization signals fed to the smart policy (0..1, null ignored). */
  function utilizations(snapshot: unknown): Record<string, number | null> {
    const s = snapshot as UsageSnapshot | null;
    if (!s) return {};
    return {
      "5h": s.fiveHour?.pct ?? null,
      "5h-used": s.fiveHour ? s.fiveHour.used / 1000 : null, // catch used-count drift when pct is null
      weekly: s.weekly.pct,
    };
  }

  const pollAccountOnce = async (accountId: string) => {
    const st = stateFor(accountId);
    const nowMs = Date.now();
    if (!shouldPoll(st.backoff, nowMs) || nowMs < st.nextDueMs) return;
    try {
      const snapshot = await pollAccount(store, accountId);
      if (snapshot) await runDrainAnalysis(store, accountId);
      st.smart.update(utilizations(snapshot));
      st.backoff = recordSuccess(st.backoff);
      st.nextDueMs = nowMs + st.smart.intervalMs(baseMs);
      // resale accounts: push the fresh token to the claude-fleet gateway
      if (fleetSyncEnabled()) await syncAccountToFleet(store, accountId).catch(() => undefined);
    } catch (err) {
      const failure = classifyFailure(err);
      st.backoff = recordFailure(st.backoff, failure, nowMs, Math.random() * 0.2);
      st.nextDueMs = st.backoff.retryNotBeforeMs ?? nowMs + baseMs;
      console.error(`[poll] account ${accountId} (${failure.kind}):`, String(err));
    }
  };

  // Each tick handles accounts one at a time and isolates failures, so one
  // bad row (e.g. tokens that no longer decrypt) can never stop the others or
  // crash the process. A guard prevents overlapping ticks.
  let polling = false;
  const pollAll = async () => {
    if (polling) return;
    polling = true;
    try {
      for (const id of await store.listAccountIds("oauth")) {
        try {
          await pollAccountOnce(id);
        } catch (err) {
          console.error(`[poll] ${id}:`, String(err));
        }
      }
    } catch (err) {
      console.error("[poll] tick failed:", String(err));
    } finally {
      polling = false;
    }
  };
  // First poll shortly after boot, then tick frequently; each account's own
  // schedule (smart interval + backoff) decides whether it actually fires.
  setTimeout(pollAll, 5_000).unref();
  setInterval(pollAll, Math.min(30_000, baseMs)).unref();

  let autopiloting = false;
  const autopilotTick = async () => {
    if (autopiloting) return;
    autopiloting = true;
    const now = new Date();
    try {
      for (const id of await store.listAccountIds("oauth")) {
        try {
          await runAutopilotFor(store, id, now, pollAccount);
        } catch (err) {
          console.error(`[autopilot] ${id}:`, String(err));
        }
      }
    } catch (err) {
      console.error("[autopilot] tick failed:", String(err));
    } finally {
      autopiloting = false;
    }
  };
  setInterval(autopilotTick, 60_000).unref();

  const retentionTick = async () => {
    try {
      for (const id of await store.listAccountIds()) {
        try {
          const days = (await store.getSettings(id)).history.retentionDays;
          if (days > 0) {
            const removed = await store.pruneOlderThan(id, new Date(Date.now() - days * 86_400_000).toISOString());
            if (removed) console.log(`[retention] pruned ${removed} rows for ${id}`);
          }
        } catch (err) {
          console.error(`[retention] ${id}:`, String(err));
        }
      }
    } catch (err) {
      console.error("[retention] tick failed:", String(err));
    }
  };
  setTimeout(retentionTick, 60_000).unref();
  setInterval(retentionTick, 60 * 60_000).unref();
}

/**
 * One autopilot decision for one account at `now`. Exported for tests and for
 * running the same logic from a one-off script.
 */
export async function runAutopilotFor(
  store: Store,
  accountId: string,
  now: Date,
  pollAccount?: (store: Store, accountId: string) => Promise<unknown>,
  start: typeof startWindow = startWindow
): Promise<"fired" | "skipped" | "failed" | null> {
  const settings = await store.getSettings(accountId);
  if (settings.autopilot.mode === "off") return null;
  const fired = await store.autopilotSlotKeys(accountId, new Date(now.getTime() - 2 * 86_400_000).toISOString());
  const slot = dueSlot(settings, now, fired);
  if (!slot) return null;
  // Claim the slot first so a second tick can never double-fire it. Failed
  // slots are re-claimable (a few attempts) and a crash mid-send goes stale.
  if (!(await store.claimAutopilotSlot(accountId, slot.key))) return null;

  const latest = await store.latestSnapshot(accountId);
  const decision = decideSlot(latest?.fiveHour?.resetsAt ?? null, now);
  if (decision.action === "skip") {
    await store.updateAutopilotRun(accountId, slot.key, "skipped", decision.reason);
    return "skipped";
  }
  const account = await store.getAccount(accountId);
  if (!account) return null;
  try {
    const token = await store.getValidAccessToken(account);
    await start({ access_token: token });
    const label = settings.autopilot.mode === "fixed" ? "Scheduled" : `Autopilot window ${slot.index + 1}`;
    await store.updateAutopilotRun(accountId, slot.key, "fired", `${label} started`);
    await store.addNotification(accountId, "window_started", `${label}: a fresh 5-hour window just opened.`);
    if (pollAccount) pollAccount(store, accountId).catch(() => undefined);
    return "fired";
  } catch (err) {
    await store.updateAutopilotRun(accountId, slot.key, "failed", String(err instanceof Error ? err.message : err).slice(0, 300));
    console.error(`[autopilot] start failed for ${accountId}:`, String(err));
    return "failed";
  }
}
