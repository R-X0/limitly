import React, { useEffect, useState } from "react";
import { api } from "./api.js";
import type { NotificationRow } from "./api.js";
import { IconAlert, IconBell, IconCalendar, IconCalendarClock, IconFlame, IconGauge, IconHourglass, IconSparkle } from "./icons.js";
import { fmtClockTz, fmtDayTz, sqlTime, toast } from "./ui.js";
import { Link } from "./router.js";

const KIND: Record<string, { label: string; icon: React.ReactNode; tone: string }> = {
  threshold: { label: "Usage", icon: <IconGauge size={16} />, tone: "warn" },
  weekly_threshold: { label: "Weekly", icon: <IconCalendar size={16} />, tone: "warn" },
  quota_reset: { label: "Reset", icon: <IconSparkle size={16} />, tone: "ok" },
  use_it_or_lose_it: { label: "Use it or lose it", icon: <IconHourglass size={16} />, tone: "amber" },
  pace: { label: "Pace", icon: <IconFlame size={16} />, tone: "amber" },
  weekly_pace: { label: "Weekly pace", icon: <IconFlame size={16} />, tone: "amber" },
  window_started: { label: "Autopilot", icon: <IconCalendarClock size={16} />, tone: "clay" },
};

export function AlertsPage({ tz, onRead }: { tz: string; onRead: () => void }) {
  const [rows, setRows] = useState<NotificationRow[] | null>(null);

  useEffect(() => {
    api
      .notifications()
      .then(async (r) => {
        setRows(r.notifications);
        if (r.unread > 0) {
          await api.markRead();
          onRead();
        }
      })
      .catch((e) => toast(`Couldn't load alerts: ${(e as Error).message}`, "error"));
  }, []);

  if (!rows) return <div className="page-loading">Loading alerts…</div>;

  const groups = new Map<string, NotificationRow[]>();
  for (const r of rows) {
    const day = fmtDayTz(sqlTime(r.created_at), tz);
    groups.set(day, [...(groups.get(day) ?? []), r]);
  }

  return (
    <div className="page page-narrow">
      <div className="page-head">
        <div>
          <h1>Alerts</h1>
          <p className="page-sub">
            Threshold, pace, reset and autopilot alerts from the last 100 events. Choose what fires and where it goes in{" "}
            <Link to="/settings">Settings</Link>.
          </p>
        </div>
      </div>
      {rows.length === 0 ? (
        <section className="card empty-state">
          <IconBell size={22} />
          <p>No alerts yet. They show up here as your usage crosses the thresholds you set.</p>
        </section>
      ) : (
        [...groups.entries()].map(([day, items]) => (
          <section key={day} className="alert-group">
            <h3 className="alert-day">{day}</h3>
            <div className="card alert-list">
              {items.map((n) => {
                const k = KIND[n.kind] ?? { label: "Alert", icon: <IconAlert size={16} />, tone: "clay" };
                return (
                  <div key={n.id} className={"alert-row" + (n.read_at ? "" : " unread")}>
                    <span className={`alert-icon tone-${k.tone}`}>{k.icon}</span>
                    <div className="alert-body">
                      <span className="alert-kind">{k.label}</span>
                      <p>{n.message}</p>
                    </div>
                    <span className="muted small alert-time">{fmtClockTz(sqlTime(n.created_at), tz)}</span>
                  </div>
                );
              })}
            </div>
          </section>
        ))
      )}
    </div>
  );
}
