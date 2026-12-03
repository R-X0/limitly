import React, { useEffect, useMemo, useState } from "react";
import { api } from "./api.js";
import type { AutopilotInfo, AutopilotMode, Settings } from "./api.js";
import { IconCalendarClock, IconCheck, IconSparkle } from "./icons.js";
import { DayPicker, HourSelect, Segmented, Toggle, WEEKDAYS, fmtClockTz, fmtDayTz, hourLabel, sqlTime, toast } from "./ui.js";

type Plan = AutopilotInfo["plan"];

const MODE_OPTIONS: Array<{ value: AutopilotMode; label: string }> = [
  { value: "off", label: "Off" },
  { value: "fixed", label: "Fixed time" },
  { value: "autopilot", label: "Autopilot" },
];

const LEAD_OPTIONS = Array.from({ length: 20 }, (_, i) => i * 15);

function fmtLead(min: number): string {
  if (min === 0) return "At workday start";
  const h = Math.floor(min / 60);
  const m = min % 60;
  return `${h ? `${h}h ` : ""}${m ? `${m}m ` : ""}before`;
}

function daysLabel(days: number[]): string {
  const key = [...days].sort().join(",");
  if (key === "1,2,3,4,5") return "Mon-Fri";
  if (key === "0,1,2,3,4,5,6") return "every day";
  return [1, 2, 3, 4, 5, 6, 0].filter((d) => days.includes(d)).map((d) => WEEKDAYS[d]).join(", ");
}

export function AutopilotPage({ onChange }: { onChange: () => void }) {
  const [info, setInfo] = useState<AutopilotInfo | null>(null);
  const [saved, setSaved] = useState<Settings | null>(null);
  const [draft, setDraft] = useState<Settings | null>(null);
  const [preview, setPreview] = useState<Plan | null>(null);
  const [saving, setSaving] = useState(false);

  const load = async () => {
    const [a, s] = await Promise.all([api.autopilot(), api.settings()]);
    setInfo(a);
    setSaved(s.settings);
    setDraft(s.settings);
    setPreview(a.plan);
  };
  useEffect(() => {
    load().catch((e) => toast(`Couldn't load autopilot: ${(e as Error).message}`, "error"));
  }, []);

  const dirty = useMemo(() => JSON.stringify(draft) !== JSON.stringify(saved), [draft, saved]);

  // Live plan preview for the draft workday.
  useEffect(() => {
    if (!draft) return;
    const w = draft.workday;
    if (w.endHour <= w.startHour) return;
    const t = setTimeout(() => {
      api.previewPlan(w, draft.autopilot.leadMinutes).then(setPreview).catch(() => undefined);
    }, 150);
    return () => clearTimeout(t);
  }, [draft?.workday.startHour, draft?.workday.endHour, draft?.workday.days.join(","), draft?.autopilot.leadMinutes]);

  if (!info || !draft || !saved) return <div className="page-loading">Loading autopilot…</div>;

  const set = (fn: (d: Settings) => Settings) => setDraft((d) => (d ? fn(structuredClone(d)) : d));
  const tz = saved.timezone;
  const mode = draft.autopilot.mode;
  const invalidHours = draft.workday.endHour <= draft.workday.startHour;
  const noDays = mode === "autopilot" && draft.workday.days.length === 0;

  const save = async () => {
    setSaving(true);
    try {
      await api.saveSettings({ workday: draft.workday, autopilot: draft.autopilot });
      toast(mode === "off" ? "Autopilot turned off" : "Autopilot saved");
      await load();
      onChange();
    } catch (e) {
      const err = e as { errors?: string[]; message: string };
      toast(err.errors?.[0] ?? err.message, "error");
    } finally {
      setSaving(false);
    }
  };

  const sug = info.suggestion;
  const sugDiffers =
    sug &&
    (sug.startHour !== draft.workday.startHour ||
      sug.endHour !== draft.workday.endHour ||
      sug.days.join(",") !== [...draft.workday.days].sort().join(","));

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Autopilot</h1>
          <p className="page-sub">
            Opens your 5-hour windows on a plan built around your workday. Each start is a single 1-token request,
            and it never fires while a window is already running.
          </p>
        </div>
        <Segmented
          label="Autopilot mode"
          value={mode}
          options={MODE_OPTIONS}
          onChange={(m) => set((d) => ({ ...d, autopilot: { ...d.autopilot, mode: m } }))}
        />
      </div>

      {mode === "autopilot" && sug && sugDiffers && (
        <div className="suggest">
          <IconSparkle size={18} />
          <div>
            <b>Learned from your history.</b> Over your last {sug.basedOnDays} active days you usually work{" "}
            {hourLabel(sug.startHour)}-{hourLabel(sug.endHour)} on {daysLabel(sug.days)}.
          </div>
          <button
            className="btn btn-ghost"
            onClick={() =>
              set((d) => ({ ...d, workday: { startHour: sug.startHour, endHour: sug.endHour, days: sug.days } }))
            }
          >
            Use these hours
          </button>
        </div>
      )}

      {mode === "off" && (
        <section className="card">
          <p className="muted">
            Autopilot is off. Your 5-hour clock starts whenever you send your first prompt, which usually means fewer
            fresh windows per day and resets that land mid-task. Switch to <b className="fg">Autopilot</b> to plan
            windows around your workday, or <b className="fg">Fixed time</b> to open one window at the same hour every
            day.
          </p>
        </section>
      )}

      {mode === "fixed" && (
        <section className="card">
          <div className="card-head">
            <h2>
              <IconCalendarClock size={16} /> Open a window every day at
            </h2>
          </div>
          <div className="field-row">
            <HourSelect
              label="Fixed start hour"
              value={draft.autopilot.fixedHour}
              onChange={(h) => set((d) => ({ ...d, autopilot: { ...d.autopilot, fixedHour: h } }))}
            />
            <span className="muted small">in {tz}</span>
          </div>
        </section>
      )}

      {mode === "autopilot" && (
        <div className="ap-grid">
          <section className="card">
            <div className="card-head">
              <h2>
                <IconCalendarClock size={16} /> Your workday
              </h2>
              <span className="muted xs">{tz}</span>
            </div>
            <div className="field">
              <span className="field-label">Hours</span>
              <div className="field-row">
                <HourSelect
                  label="Workday start"
                  value={draft.workday.startHour}
                  max={23}
                  onChange={(h) => set((d) => ({ ...d, workday: { ...d.workday, startHour: h } }))}
                />
                <span className="muted">to</span>
                <HourSelect
                  label="Workday end"
                  value={draft.workday.endHour}
                  min={1}
                  max={24}
                  onChange={(h) => set((d) => ({ ...d, workday: { ...d.workday, endHour: h } }))}
                />
              </div>
              {invalidHours && <p className="field-error">The workday has to end after it starts.</p>}
            </div>
            <div className="field">
              <span className="field-label">Days</span>
              <DayPicker days={draft.workday.days} onChange={(days) => set((d) => ({ ...d, workday: { ...d.workday, days } }))} />
              {noDays && <p className="field-error">Pick at least one day.</p>}
            </div>
            <div className="field">
              <span className="field-label">First window opens</span>
              <div className="field-row">
                <Segmented
                  label="Lead time mode"
                  value={draft.autopilot.leadMinutes === null ? "auto" : "custom"}
                  options={[
                    { value: "auto", label: "Optimized" },
                    { value: "custom", label: "Custom" },
                  ]}
                  onChange={(v) =>
                    set((d) => ({
                      ...d,
                      autopilot: { ...d.autopilot, leadMinutes: v === "auto" ? null : preview?.leadMinutes ?? 60 },
                    }))
                  }
                />
                {draft.autopilot.leadMinutes !== null && (
                  <select
                    aria-label="Lead time"
                    value={draft.autopilot.leadMinutes}
                    onChange={(e) =>
                      set((d) => ({ ...d, autopilot: { ...d.autopilot, leadMinutes: Number(e.target.value) } }))
                    }
                  >
                    {LEAD_OPTIONS.map((m) => (
                      <option key={m} value={m}>
                        {fmtLead(m)}
                      </option>
                    ))}
                  </select>
                )}
              </div>
            </div>
            <Toggle
              label="Keep windows chained"
              hint="Re-open the next planned window at each reset during your workday."
              checked={draft.autopilot.keepChain}
              onChange={(v) => set((d) => ({ ...d, autopilot: { ...d.autopilot, keepChain: v } }))}
            />
          </section>

          <section className="card plan-card">
            <div className="card-head">
              <h2>
                <IconSparkle size={16} /> Your plan
              </h2>
              {preview && preview.capacityGain > 0 && (
                <span className="gain-pill">+{Math.round(preview.capacityGain * 100)}% capacity</span>
              )}
            </div>
            {preview && !invalidHours ? (
              <PlanView plan={preview} workday={draft.workday} keepChain={draft.autopilot.keepChain} />
            ) : (
              <p className="empty">Set valid workday hours to see the plan.</p>
            )}
          </section>
        </div>
      )}

      {dirty && (
        <div className="save-bar">
          <span>You have unsaved autopilot changes.</span>
          <div className="save-bar-actions">
            <button className="btn btn-ghost" onClick={() => setDraft(saved)} disabled={saving}>
              Discard
            </button>
            <button className="btn btn-primary" onClick={save} disabled={saving || invalidHours || noDays}>
              {saving ? "Saving…" : "Save changes"}
            </button>
          </div>
        </div>
      )}

      {saved.autopilot.mode !== "off" && (
        <div className="ap-grid ap-grid-even">
          <section className="card">
            <div className="card-head">
              <h2>Coming up</h2>
            </div>
            {info.upcoming.length ? (
              <ul className="run-list">
                {info.upcoming.map((u) => (
                  <li key={u.key}>
                    <span className="run-dot run-upcoming" />
                    <span className="run-main">
                      {fmtDayTz(u.scheduledFor, tz)} · {fmtClockTz(u.scheduledFor, tz)}
                    </span>
                    <span className="muted small">
                      {saved.autopilot.mode === "fixed" ? "Daily window" : `Window ${u.index + 1}`}
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="empty">Nothing scheduled in the next week.</p>
            )}
          </section>
          <section className="card">
            <div className="card-head">
              <h2>Activity log</h2>
            </div>
            {info.runs.length ? (
              <ul className="run-list">
                {info.runs.map((r) => (
                  <li key={r.id}>
                    <span className={`run-dot run-${r.status}`} />
                    <span className="run-main">
                      {fmtDayTz(sqlTime(r.created_at), tz)} · {fmtClockTz(sqlTime(r.created_at), tz)}
                    </span>
                    <span className="muted small run-detail">
                      <b className={`run-status run-status-${r.status}`}>{r.status}</b> {r.detail}
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="empty">No runs yet. The first planned window will show up here.</p>
            )}
          </section>
        </div>
      )}
    </div>
  );
}

/** 24h strip: workday band, planned windows, and the "no autopilot" baseline for comparison. */
function PlanView({ plan, workday, keepChain }: { plan: Plan; workday: Settings["workday"]; keepChain: boolean }) {
  const pos = (min: number) => `${(Math.max(0, Math.min(1440, min)) / 1440) * 100}%`;
  const width = (a: number, b: number) => `${((Math.min(1440, b) - Math.max(0, a)) / 1440) * 100}%`;
  const ws = workday.startHour * 60;
  const we = workday.endHour * 60;
  const baseline = Array.from({ length: plan.baselineWindows }, (_, i) => ({ start: ws + i * 300, end: ws + i * 300 + 300 }));
  const planned = keepChain ? plan.windows : plan.windows.slice(0, 1);

  return (
    <div className="plan">
      <div className="plan-stats">
        <div>
          <span className="plan-num">{plan.windowsInWorkday}</span>
          <span className="muted small">fresh windows per workday</span>
        </div>
        <div>
          <span className="plan-num muted-num">{plan.baselineWindows}</span>
          <span className="muted small">without autopilot</span>
        </div>
        <div>
          <span className="plan-num">{planned[0]?.startLabel}</span>
          <span className="muted small">first window opens</span>
        </div>
      </div>

      <div className="strip-axis">
        {[0, 6, 12, 18, 24].map((h) => (
          <span key={h} style={{ left: pos(h * 60) }}>
            {hourLabel(h === 24 ? 0 : h)}
          </span>
        ))}
      </div>
      {[
        { label: "Autopilot", rows: planned, win: true },
        { label: "Default", rows: baseline, win: false },
      ].map((row) => (
        <div key={row.label} className="strip-row">
          <span className="strip-label">{row.label}</span>
          <div className="strip">
            <div className="strip-workday" style={{ left: pos(ws), width: width(ws, we) }} />
            {row.rows.map((w, i) => (
              <div
                key={i}
                className={"strip-win" + (row.win ? " win" : "")}
                style={{ left: pos(w.start), width: width(w.start, w.end) }}
                title={`Window ${i + 1}: ${hourLabel(Math.floor(w.start / 60))} → ${hourLabel(Math.floor(w.end / 60) % 24)}`}
              >
                <span>{i + 1}</span>
              </div>
            ))}
          </div>
        </div>
      ))}
      <ul className="plan-list">
        {planned.map((w, i) => (
          <li key={i}>
            <IconCheck size={14} />
            <span>
              Window {i + 1}: <b>{w.startLabel}</b> → {w.endLabel}
            </span>
            <span className="muted small">{Math.round(w.workMinutes / 6) / 10}h of your workday</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
