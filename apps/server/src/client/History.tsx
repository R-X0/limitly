import React, { useEffect, useState } from "react";
import { api } from "./api.js";
import type { HistoryReport } from "./api.js";
import { IconAlert, IconArrowRight, IconCopy } from "./icons.js";
import {
  ModelStack,
  Segmented,
  WEEKDAYS,
  fmtClockTz,
  fmtDateShort,
  fmtDayTz,
  modelColor,
  modelLabel,
  pct,
  toast,
} from "./ui.js";
import { Link } from "./router.js";

const RANGES = [
  { value: 7, label: "7 days" },
  { value: 14, label: "14 days" },
  { value: 30, label: "30 days" },
  { value: 90, label: "90 days" },
];

interface Hover {
  x: number;
  y: number;
  lines: string[];
}

/** Shared tooltip for the charts on this page, positioned within its chart box. */
function Tip({ hover }: { hover: Hover | null }) {
  if (!hover) return null;
  return (
    <div className="chart-tip" style={{ left: hover.x, top: hover.y }} role="status">
      {hover.lines.map((l, i) => (
        <div key={i} className={i === 0 ? "tip-title" : ""}>
          {l}
        </div>
      ))}
    </div>
  );
}

function relPos(e: React.MouseEvent, box: HTMLElement | null) {
  const r = box?.getBoundingClientRect();
  return { x: e.clientX - (r?.left ?? 0), y: e.clientY - (r?.top ?? 0) };
}

export function HistoryPage({ tz }: { tz: string }) {
  const [days, setDays] = useState<number | null>(null);
  const [report, setReport] = useState<HistoryReport | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    setLoading(true);
    api
      .history(days ?? 0)
      .then((r) => {
        setReport(r);
        if (days === null) setDays(r.days);
      })
      .catch((e) => toast(`Couldn't load history: ${(e as Error).message}`, "error"))
      .finally(() => setLoading(false));
  }, [days]);

  if (!report) return <div className="page-loading">Loading history…</div>;
  const s = report.summary;
  const empty = s.windows === 0;

  return (
    <div className={"page" + (loading ? " is-loading" : "")}>
      <div className="page-head">
        <div>
          <h1>History</h1>
          <p className="page-sub">How you've used your plan, window by window, in {report.timezone}.</p>
        </div>
        <div className="page-actions">
          <Segmented label="Lookback" value={days ?? report.days} options={RANGES} onChange={setDays} />
          <a className="btn btn-ghost" href={`/api/history.csv?days=${report.days}`} download>
            <IconCopy size={15} /> Export CSV
          </a>
        </div>
      </div>

      {empty ? (
        <section className="card">
          <p className="empty">
            No windows recorded in the last {report.days} days yet. History fills in as Limitly polls your usage.
          </p>
        </section>
      ) : (
        <>
          <div className="tiles">
            <div className="tile">
              <span className="tile-label">Average window used</span>
              <span className="tile-value">{pct(s.avgUtilization)}</span>
              <span className="tile-sub">across {s.completedWindows} completed windows</span>
            </div>
            <div className="tile tile-accent">
              <span className="tile-label">Capacity left on the table</span>
              <span className="tile-value">{pct(s.unusedShare)}</span>
              <span className="tile-sub">of every window expired unused</span>
            </div>
            <div className="tile">
              <span className="tile-label">Windows per active day</span>
              <span className="tile-value">{s.windowsPerActiveDay === null ? "–" : s.windowsPerActiveDay.toFixed(1)}</span>
              <span className="tile-sub">{s.activeDays} active days</span>
            </div>
            <div className="tile">
              <span className="tile-label">Lockouts</span>
              <span className={"tile-value" + (s.lockouts > 0 ? " tile-bad" : "")}>{s.lockouts}</span>
              <span className="tile-sub">windows that hit the limit</span>
            </div>
          </div>

          {(s.unusedShare ?? 0) > 0.1 && (
            <div className="suggest">
              <IconAlert size={18} />
              <div>
                <b>{pct(s.unusedShare)} of your window capacity expired unused.</b> Autopilot plans your windows around
                your workday for up to {Math.round(Math.max(s.autopilotGain, 0.3) * 100)}% more usage from the same plan.
              </div>
              <Link to="/autopilot" className="btn btn-ghost">
                Open autopilot <IconArrowRight size={15} />
              </Link>
            </div>
          )}

          <section className="card">
            <div className="card-head">
              <h2>Window utilization by day</h2>
              <span className="muted xs">average peak of the windows opened each day</span>
            </div>
            <DailyBars report={report} />
          </section>

          <div className="ap-grid ap-grid-even">
            <section className="card">
              <div className="card-head">
                <h2>When you use Claude</h2>
                <span className="muted xs">a typical week, by hour</span>
              </div>
              <Heatmap heatmap={report.heatmap} />
            </section>
            <section className="card">
              <div className="card-head">
                <h2>Weekly limit trend</h2>
              </div>
              <WeeklyTrend points={report.weeklyTrend} tz={tz} />
            </section>
          </div>

          <div className="ap-grid">
            <section className="card">
              <div className="card-head">
                <h2>Recent windows</h2>
                <span className="muted xs">{report.windows.length} in range</span>
              </div>
              <WindowTable report={report} tz={tz} />
            </section>
            <section className="card">
              <div className="card-head">
                <h2>Model mix</h2>
              </div>
              {report.modelMix.length ? (
                <ModelStack
                  rows={report.modelMix.map((m) => ({ label: modelLabel(m.model), color: modelColor(m.model), value: m.count }))}
                />
              ) : (
                <p className="empty">No per-model data in this range.</p>
              )}
            </section>
          </div>
        </>
      )}
    </div>
  );
}

function DailyBars({ report }: { report: HistoryReport }) {
  const [hover, setHover] = useState<Hover | null>(null);
  const box = React.useRef<HTMLDivElement>(null);
  const n = report.daily.length;
  const H = 160;
  const labelEvery = n <= 14 ? 1 : n <= 30 ? 5 : 15;
  return (
    <div className="chart" ref={box} onMouseLeave={() => setHover(null)}>
      <div className="bars" style={{ height: H }}>
        {[1, 0.5].map((g) => (
          <div key={g} className="gridline" style={{ bottom: `${g * 100}%` }}>
            <span>{g * 100}%</span>
          </div>
        ))}
        {report.daily.map((d) => {
          const v = d.avgPeakPct ?? 0;
          return (
            <div
              key={d.date}
              className="bar-slot"
              onMouseMove={(e) => {
                const p = relPos(e, box.current);
                setHover({
                  ...p,
                  lines: [
                    fmtDateShort(d.date),
                    d.windows ? `${d.windows} window${d.windows > 1 ? "s" : ""} · avg ${pct(d.avgPeakPct)} used` : "No windows",
                    ...(d.lockouts ? [`${d.lockouts} lockout${d.lockouts > 1 ? "s" : ""}`] : []),
                  ],
                });
              }}
            >
              <div className={"bar" + (d.lockouts ? " bar-lock" : "")} style={{ height: `${Math.max(v * 100, d.windows ? 2 : 0)}%` }} />
              {d.lockouts > 0 && <span className="lock-mark" aria-label="lockout" />}
            </div>
          );
        })}
      </div>
      <div className="bar-labels">
        {report.daily.map((d, i) => (
          <span key={d.date}>{(n - 1 - i) % labelEvery === 0 ? fmtDateShort(d.date) : ""}</span>
        ))}
      </div>
      <div className="chart-legend">
        <span>
          <i className="lg-bar" /> Average window used
        </span>
        <span>
          <i className="lg-lock" /> Day with a lockout
        </span>
      </div>
      <Tip hover={hover} />
    </div>
  );
}

function Heatmap({ heatmap }: { heatmap: number[][] }) {
  const [hover, setHover] = useState<Hover | null>(null);
  const box = React.useRef<HTMLDivElement>(null);
  const max = Math.max(0.0001, ...heatmap.flat());
  const order = [1, 2, 3, 4, 5, 6, 0];
  return (
    <div className="chart" ref={box} onMouseLeave={() => setHover(null)}>
      <div className="heat">
        {order.map((d) => (
          <React.Fragment key={d}>
            <span className="heat-day">{WEEKDAYS[d]}</span>
            {heatmap[d].map((v, h) => (
              <span
                key={h}
                className="heat-cell"
                style={{ background: v > 0 ? `rgba(217, 119, 87, ${0.14 + 0.86 * (v / max)})` : undefined }}
                onMouseMove={(e) =>
                  setHover({
                    ...relPos(e, box.current),
                    lines: [
                      `${WEEKDAYS[d]} ${String(h).padStart(2, "0")}:00`,
                      v > 0 ? `Typical: ${Math.max(1, Math.round(v * 100))}% of a window` : "Usually idle",
                    ],
                  })
                }
              />
            ))}
          </React.Fragment>
        ))}
        <span />
        {Array.from({ length: 24 }, (_, h) => (
          <span key={h} className="heat-hour">
            {h % 6 === 0 ? String(h).padStart(2, "0") : ""}
          </span>
        ))}
      </div>
      <div className="chart-legend">
        <span className="heat-scale">
          Less <i style={{ opacity: 0.25 }} /> <i style={{ opacity: 0.55 }} /> <i /> More
        </span>
      </div>
      <Tip hover={hover} />
    </div>
  );
}

function WeeklyTrend({ points, tz }: { points: HistoryReport["weeklyTrend"]; tz: string }) {
  const [hover, setHover] = useState<(Hover & { i: number }) | null>(null);
  const box = React.useRef<HTMLDivElement>(null);
  if (points.length < 2) return <p className="empty">Not enough weekly data yet.</p>;
  const W = 600;
  const H = 180;
  const t0 = Date.parse(points[0].at);
  const t1 = Date.parse(points[points.length - 1].at);
  const x = (at: string) => ((Date.parse(at) - t0) / Math.max(1, t1 - t0)) * W;
  const y = (p: number) => H - Math.min(1, p) * H;
  const line = points.map((p, i) => `${i ? "L" : "M"}${x(p.at).toFixed(1)} ${y(p.pct).toFixed(1)}`).join(" ");
  const area = `${line} L${W} ${H} L0 ${H} Z`;
  const onMove = (e: React.MouseEvent) => {
    const r = box.current?.getBoundingClientRect();
    if (!r) return;
    const fx = ((e.clientX - r.left) / r.width) * W;
    let best = 0;
    for (let i = 1; i < points.length; i++) if (Math.abs(x(points[i].at) - fx) < Math.abs(x(points[best].at) - fx)) best = i;
    const p = points[best];
    setHover({ ...relPos(e, box.current), i: best, lines: [`${fmtDayTz(p.at, tz)} ${fmtClockTz(p.at, tz)}`, `${pct(p.pct)} of weekly limit`] });
  };
  const hp = hover ? points[hover.i] : null;
  return (
    <div className="chart" ref={box} onMouseMove={onMove} onMouseLeave={() => setHover(null)}>
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="trend" aria-label="Weekly limit over time">
        <defs>
          <linearGradient id="trendFill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="#d97757" stopOpacity="0.28" />
            <stop offset="1" stopColor="#d97757" stopOpacity="0" />
          </linearGradient>
        </defs>
        {[0.5, 1].map((g) => (
          <line key={g} x1="0" x2={W} y1={y(g)} y2={y(g)} className="trend-grid" vectorEffect="non-scaling-stroke" />
        ))}
        <path d={area} fill="url(#trendFill)" />
        <path d={line} fill="none" stroke="#d97757" strokeWidth="2" vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
        {hp && (
          <line x1={x(hp.at)} x2={x(hp.at)} y1="0" y2={H} className="trend-cross" vectorEffect="non-scaling-stroke" />
        )}
      </svg>
      {hp && (
        <span
          className="trend-dot"
          style={{ left: `${(x(hp.at) / W) * 100}%`, top: `${(y(hp.pct) / H) * 100}%` }}
        />
      )}
      <div className="trend-axis">
        <span>{fmtDayTz(points[0].at, tz)}</span>
        <span>100% line = weekly limit</span>
        <span>{fmtDayTz(points[points.length - 1].at, tz)}</span>
      </div>
      <Tip hover={hover} />
    </div>
  );
}

function WindowTable({ report, tz }: { report: HistoryReport; tz: string }) {
  const rows = report.windows.slice(0, 12);
  return (
    <div className="table-wrap">
      <table className="data-table">
        <thead>
          <tr>
            <th>Opened</th>
            <th>Reset</th>
            <th className="num">Peak</th>
            <th>Status</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((w) => (
            <tr key={w.startedAt}>
              <td>
                {fmtDayTz(w.startedAt, tz)} <span className="muted">{fmtClockTz(w.startedAt, tz)}</span>
              </td>
              <td className="muted">{fmtClockTz(w.resetsAt, tz)}</td>
              <td className="num">
                <span className="peak">
                  <span className="peak-bar">
                    <span style={{ width: `${(w.peakPct ?? 0) * 100}%` }} />
                  </span>
                  {pct(w.peakPct)}
                </span>
              </td>
              <td>
                {w.lockedOut ? (
                  <span className="status status-bad">Locked out</span>
                ) : !w.completed ? (
                  <span className="status status-live">Running</span>
                ) : (w.peakPct ?? 0) < 0.5 ? (
                  <span className="status status-warn">Underused</span>
                ) : (
                  <span className="status status-ok">Good</span>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
