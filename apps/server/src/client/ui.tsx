import React, { useCallback, useEffect, useRef, useState } from "react";

/** Usage color state: green < 70% <= yellow < 85% <= amber < 95% <= red. */
export type Tone = "ok" | "warn" | "amber" | "crit";

export function toneFor(pct: number | null | undefined): Tone {
  const p = pct ?? 0;
  if (p >= 0.95) return "crit";
  if (p >= 0.85) return "amber";
  if (p >= 0.7) return "warn";
  return "ok";
}

/** Horizontal progress meter; fill width and color animate on change. */
export function Meter({ pct, size = "md" }: { pct: number | null; size?: "sm" | "md" | "lg" }) {
  const v = pct === null ? 0 : Math.max(0, Math.min(1, pct));
  return (
    <div
      className={`meter meter-${size} tone-${toneFor(pct)}`}
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(v * 100)}
    >
      <div className="meter-fill" style={{ width: `${v * 100}%` }} />
    </div>
  );
}

/** Current time, re-rendered every `intervalMs` (default 1s) for live countdowns. */
export function useNow(intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}

/** "2h 14m 05s" / "14m 05s" / "resetting..." */
export function fmtDuration(ms: number, withSeconds = true): string {
  if (ms <= 0) return "resetting…";
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = String(s).padStart(2, "0");
  if (h > 0) return withSeconds ? `${h}h ${String(m).padStart(2, "0")}m ${ss}s` : `${h}h ${m}m`;
  return withSeconds ? `${m}m ${ss}s` : `${m}m`;
}

/**
 * Model palette, validated for the dark card surface (#1e1d1b) with the
 * dataviz validator: lightness band, chroma floor, CVD and normal-vision
 * separation all pass. Fixed order: Sonnet, Opus, Haiku, then "other" gray.
 */
export const MODEL_COLORS = { sonnet: "#cc6a4a", opus: "#4d8fd6", haiku: "#a8922a", other: "#77726a" };

/** Stable color per model family. */
export function modelColor(model: string): string {
  const m = model.toLowerCase();
  if (m.includes("opus")) return MODEL_COLORS.opus;
  if (m.includes("sonnet")) return MODEL_COLORS.sonnet;
  if (m.includes("haiku")) return MODEL_COLORS.haiku;
  return MODEL_COLORS.other;
}

/** Proper-case family name for a raw model id ("claude-sonnet-5-5" -> "Sonnet"). */
export function modelLabel(model: string): string {
  const m = model.toLowerCase();
  if (m.includes("opus")) return "Opus";
  if (m.includes("sonnet")) return "Sonnet";
  if (m.includes("haiku")) return "Haiku";
  if (m.includes("fable")) return "Fable";
  return model;
}

/** One stacked horizontal bar with a segment per model. */
export function ModelStack({ rows }: { rows: Array<{ label: string; color: string; value: number }> }) {
  const total = rows.reduce((a, r) => a + r.value, 0) || 1;
  return (
    <div className="stack">
      <div className="stack-bar">
        {rows.map((r) => (
          <div
            key={r.label}
            className="stack-seg"
            style={{ width: `${(r.value / total) * 100}%`, background: r.color }}
            title={`${r.label} ${Math.round((r.value / total) * 100)}%`}
          />
        ))}
      </div>
      <ul className="stack-legend">
        {rows.map((r) => (
          <li key={r.label}>
            <span className="dot" style={{ background: r.color }} />
            <span className="stack-name">{r.label}</span>
            <span className="stack-pct">{Math.round((r.value / total) * 100)}%</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/* ---------- form controls ---------- */

export function Toggle({
  checked,
  onChange,
  label,
  hint,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label: string;
  hint?: string;
}) {
  return (
    <label className="toggle-row">
      <span className="toggle-text">
        <span className="toggle-label">{label}</span>
        {hint && <span className="toggle-hint">{hint}</span>}
      </span>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        className={"switch" + (checked ? " on" : "")}
        onClick={() => onChange(!checked)}
      >
        <span className="switch-knob" />
      </button>
    </label>
  );
}

export function Segmented<T extends string | number>({
  value,
  options,
  onChange,
  label,
}: {
  value: T;
  options: Array<{ value: T; label: string }>;
  onChange: (v: T) => void;
  label: string;
}) {
  return (
    <div className="segmented" role="radiogroup" aria-label={label}>
      {options.map((o) => (
        <button
          key={String(o.value)}
          type="button"
          role="radio"
          aria-checked={o.value === value}
          className={o.value === value ? "active" : ""}
          onClick={() => onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export const hourLabel = (h: number) => `${String(h % 24).padStart(2, "0")}:00`;

export function HourSelect({
  value,
  onChange,
  min = 0,
  max = 23,
  label,
}: {
  value: number;
  onChange: (v: number) => void;
  min?: number;
  max?: number;
  label: string;
}) {
  return (
    <select value={value} onChange={(e) => onChange(Number(e.target.value))} aria-label={label}>
      {Array.from({ length: max - min + 1 }, (_, i) => min + i).map((h) => (
        <option key={h} value={h}>
          {h === 24 ? "24:00" : hourLabel(h)}
        </option>
      ))}
    </select>
  );
}

export const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export function DayPicker({ days, onChange }: { days: number[]; onChange: (d: number[]) => void }) {
  return (
    <div className="day-picker" role="group" aria-label="Workdays">
      {[1, 2, 3, 4, 5, 6, 0].map((d) => {
        const on = days.includes(d);
        return (
          <button
            key={d}
            type="button"
            aria-pressed={on}
            className={on ? "on" : ""}
            onClick={() => onChange(on ? days.filter((x) => x !== d) : [...days, d].sort())}
          >
            {WEEKDAYS[d]}
          </button>
        );
      })}
    </div>
  );
}

/* ---------- toasts ---------- */

export type ToastKind = "ok" | "error";
let pushToast: ((msg: string, kind?: ToastKind) => void) | null = null;
export function toast(msg: string, kind: ToastKind = "ok") {
  pushToast?.(msg, kind);
}

export function Toaster() {
  const [items, setItems] = useState<Array<{ id: number; msg: string; kind: ToastKind }>>([]);
  const seq = useRef(0);
  const push = useCallback((msg: string, kind: ToastKind = "ok") => {
    const id = ++seq.current;
    setItems((xs) => [...xs.slice(-2), { id, msg, kind }]);
    setTimeout(() => setItems((xs) => xs.filter((x) => x.id !== id)), 3200);
  }, []);
  useEffect(() => {
    pushToast = push;
    return () => {
      pushToast = null;
    };
  }, [push]);
  return (
    <div className="toaster" aria-live="polite">
      {items.map((t) => (
        <div key={t.id} className={`toast toast-${t.kind}`}>
          {t.msg}
        </div>
      ))}
    </div>
  );
}

/* ---------- formatting in the account's timezone ---------- */

export function fmtClockTz(iso: string, tz: string): string {
  return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", timeZone: tz });
}
export function fmtDayTz(iso: string, tz: string): string {
  return new Date(iso).toLocaleDateString([], { weekday: "short", month: "short", day: "numeric", timeZone: tz });
}
export function fmtDateShort(date: string): string {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString([], { month: "short", day: "numeric", timeZone: "UTC" });
}
export function pct(v: number | null | undefined, digits = 0): string {
  return v === null || v === undefined ? "–" : `${(v * 100).toFixed(digits)}%`;
}

/** SQLite datetime('now') ("2026-12-02 15:04:05", UTC) or ISO -> ISO. */
export function sqlTime(s: string): string {
  return s.includes("T") ? s : s.replace(" ", "T") + "Z";
}
