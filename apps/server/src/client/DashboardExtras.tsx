import React, { useEffect, useRef, useState } from "react";
import { api } from "./api.js";
import type { DashboardData, DrainEvent, PingSettings, Snapshot } from "./api.js";
import { fmtClockTz, fmtDayTz, toast } from "./ui.js";
import { IconFlame, IconHourglass } from "./icons.js";
import { downloadUsageCard } from "./usageCard.js";

const PINGS: Array<[keyof PingSettings, string]> = [
  ["fiveHourReset", "Alert me when my 5h window resets"],
  ["usage80", "Alert me at 80% usage"],
  ["weeklyReset", "Alert me when weekly quota resets"],
];

export function LimitForecast({ forecast, snapshot, tz }: {
  forecast: DashboardData["forecast"] | undefined;
  snapshot: Snapshot | null;
  tz: string;
}) {
  const window = snapshot?.fiveHour;
  const now = Date.now();
  const current = window && Date.parse(window.resetsAt) > now;
  let message = current ? "Collecting usage history for this window." : "The forecast starts with your next 5-hour window.";
  if (current && forecast?.resetsAt === Date.parse(window.resetsAt)) {
    if (forecast.utilizationPct >= 100) message = "You've reached your 5h cap.";
    else if (forecast.projectedCapAt !== null) {
      message = forecast.projectedCapAt <= now
        ? "At your current pace, you may have reached your 5h cap."
        : `At your current pace, you'll hit your 5h cap at ~${fmtClockTz(new Date(forecast.projectedCapAt).toISOString(), tz)}`;
    } else if (forecast.percentagePointsPerHour !== null) {
      message = "At your current pace, you'll stay below your 5h cap until reset.";
    }
  }

  return (
    <section className="card limit-forecast">
      <div>
        <h2>Limit Forecast</h2>
        <p>{message}</p>
      </div>
      {current && forecast?.resetsAt === Date.parse(window.resetsAt) && (
        <span className="chip">Confidence: {forecast.confidence}</span>
      )}
    </section>
  );
}

/** "Fast burn: +12% in 18 min" / "Expired unused: 17% left at reset". */
export function drainLabel(e: DrainEvent): string {
  if (e.kind === "expired_unused") return `Expired unused: ${Math.round(100 - e.fromPct)}% left at reset`;
  const jump = Math.round(e.toPct - e.fromPct);
  return `Fast burn: +${jump}% in ${e.minutes ?? "?"} min${e.scope === "weekly" ? " (weekly)" : ""}`;
}

export function DrainDetector({ accountId, refreshKey, tz }: {
  accountId: string | undefined;
  /** Changes whenever a new reading arrives, so the list follows the dashboard. */
  refreshKey: string | undefined;
  tz: string;
}) {
  const [events, setEvents] = useState<DrainEvent[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    api.drain().then((result) => {
      if (!active || (accountId && result.accountId !== accountId)) return;
      setEvents(result.events.slice(0, 8));
      setFailed(false);
    }).catch(() => {
      if (active) setFailed(true);
    });
    return () => { active = false; };
  }, [accountId, refreshKey]);

  return (
    <section className="card drain-detector">
      <div className="card-head">
        <h2><IconFlame size={16} /> Drain detector</h2>
        <span className="muted xs">jumps over 8% in 30 min · windows reset with over 15% left</span>
      </div>
      {failed ? (
        <p className="empty">Drain events couldn't load. Try refreshing.</p>
      ) : !events ? (
        <p className="empty">Loading drain events…</p>
      ) : events.length === 0 ? (
        <p className="empty">No drains detected yet. Sudden usage spikes and wasted windows show up here.</p>
      ) : (
        <div className="drain-list">
          {events.map((e) => (
            <div key={e.id} className="alert-row">
              <span className={`alert-icon tone-${e.kind === "fast_burn" ? "amber" : "warn"}`}>
                {e.kind === "fast_burn" ? <IconFlame size={16} /> : <IconHourglass size={16} />}
              </span>
              <div className="alert-body">
                <span className="alert-kind">{drainLabel(e)}</span>
                <p>{e.note}</p>
              </div>
              <span className="muted small alert-time">{fmtDayTz(e.detectedAt, tz)} · {fmtClockTz(e.detectedAt, tz)}</span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function useBrowserPings(accountId: string | undefined, pings: PingSettings | undefined, snapshot: Snapshot | null) {
  const delivered = useRef(new Set<string>());
  useEffect(() => {
    if (!accountId || !pings || !snapshot || typeof Notification === "undefined" || Notification.permission !== "granted") return;
    const send = (kind: string, reset: number, body: string) => {
      if (Notification.permission !== "granted") return;
      const key = `limitly.ping.${accountId}.${kind}`;
      const tag = `${key}.${reset}`;
      if (delivered.current.has(tag)) return;
      try {
        if (localStorage.getItem(key) === String(reset)) return;
      } catch { /* Browser storage can be disabled. */ }
      try {
        new Notification("Limitly", { body, tag });
      } catch { return; }
      delivered.current.add(tag);
      try {
        localStorage.setItem(key, String(reset));
      } catch { /* Keep the in-memory record. */ }
    };

    const fiveHour = Date.parse(snapshot.fiveHour?.resetsAt ?? "");
    const weekly = Date.parse(snapshot.weekly.resetsAt ?? "");
    const now = Date.now();
    if (pings.usage80 && fiveHour > now && (snapshot.fiveHour?.pct ?? 0) >= 0.8) {
      send("usage80", fiveHour, "You've reached 80% of your 5-hour limit.");
    }
    const timers: ReturnType<typeof setTimeout>[] = [];
    const schedule = (enabled: boolean, kind: string, reset: number, body: string) => {
      const delay = reset - Date.now();
      if (!enabled || !Number.isFinite(delay) || delay <= 0 || delay > 2_147_483_647) return;
      timers.push(setTimeout(() => send(kind, reset, body), delay));
    };
    schedule(pings.fiveHourReset, "fiveHourReset", fiveHour, "Your 5-hour window has reset.");
    schedule(pings.weeklyReset, "weeklyReset", weekly, "Your weekly quota has reset.");
    return () => timers.forEach(clearTimeout);
  }, [accountId, pings, snapshot]);
}

export function DashboardExtras({ data, setData, snapshot, failed, accountId, tz }: {
  data: DashboardData | null;
  setData: React.Dispatch<React.SetStateAction<DashboardData | null>>;
  snapshot: Snapshot | null;
  failed: boolean;
  accountId: string | undefined;
  tz: string;
}) {
  const [savingPings, setSavingPings] = useState(false);
  const [voting, setVoting] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [permission, setPermission] = useState(() =>
    typeof Notification === "undefined" ? "unsupported" : Notification.permission);
  useBrowserPings(data?.accountId, data?.pings, snapshot);

  async function changePing(key: keyof PingSettings, checked: boolean) {
    if (!data) return;
    setSavingPings(true);
    try {
      if (checked && typeof Notification !== "undefined" && Notification.permission === "default") {
        setPermission(await Notification.requestPermission());
      }
      const pings = await api.savePings({ ...data.pings, [key]: checked });
      setData((current) => current?.accountId === data.accountId ? { ...current, pings } : current);
    } catch {
      toast("Couldn't save notification settings. Try again.", "error");
    } finally {
      setSavingPings(false);
    }
  }

  async function vote(tighter: boolean) {
    if (!data) return;
    setVoting(true);
    try {
      const weather = await api.voteWeather(tighter);
      setData((current) => current?.accountId === data.accountId ? { ...current, weather } : current);
    } catch {
      toast("Couldn't save your vote. Try again.", "error");
    } finally {
      setVoting(false);
    }
  }

  async function download() {
    if (!snapshot) return;
    setDownloading(true);
    try {
      await downloadUsageCard(snapshot);
    } catch {
      toast("Couldn't download the stats card. Try again.", "error");
    } finally {
      setDownloading(false);
    }
  }

  const weather = data?.weather;
  return (
    <>
      <div className="dash-grid dashboard-extras">
        <section className="card">
          <div className="card-head"><h2>Ping Hub</h2></div>
          <fieldset className="ping-options" disabled={!data || savingPings}>
            <legend className="sr-only">Browser notifications</legend>
            {PINGS.map(([key, label]) => (
              <label key={key}>
                <input type="checkbox" role="switch" checked={data?.pings[key] ?? false}
                  onChange={(event) => void changePing(key, event.currentTarget.checked)} />
                {label}
              </label>
            ))}
          </fieldset>
          <p className="muted small card-note">
            {permission === "unsupported" ? "This browser doesn't support dashboard notifications."
              : permission === "denied" ? "Allow notifications for Limitly in your browser settings."
              : "Browser alerts appear while this dashboard is open."}
          </p>
        </section>
        <section className="card">
          <div className="card-head"><h2>Claude Weather</h2></div>
          <p>How do Claude's limits feel today?</p>
          <div className="card-actions">
            <button className="btn btn-ghost weather-vote" disabled={!data || voting}
              aria-pressed={weather?.vote === false} onClick={() => void vote(false)}>👍 Feel fine</button>
            <button className="btn btn-ghost weather-vote" disabled={!data || voting}
              aria-pressed={weather?.vote === true} onClick={() => void vote(true)}>👎 Feel tighter</button>
          </div>
          <p className="muted small card-note" aria-live="polite">
            {weather?.total ? `${Math.round(100 * weather.tighter / weather.total)}% of users say limits feel tighter this week`
              : weather ? "Be the first to vote." : ""}
          </p>
        </section>
      </div>
      <DrainDetector accountId={accountId} refreshKey={snapshot?.fetchedAt} tz={tz} />
      {failed && <p className="muted small">Dashboard extras couldn't load. Try refreshing.</p>}
      <div className="card-actions">
        <button className="btn btn-ghost" disabled={!snapshot || downloading} onClick={() => void download()}>
          {downloading ? "Creating stats card…" : "Download Stats Card"}
        </button>
      </div>
    </>
  );
}
