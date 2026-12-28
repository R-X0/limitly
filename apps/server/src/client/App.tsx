import React, { useCallback, useEffect, useRef, useState } from "react";
import { Landing, ConnectClaude } from "./Landing.js";
import {
  IconAlert,
  IconBell,
  IconCalendar,
  IconCalendarClock,
  IconClock,
  IconGauge,
  IconLogOut,
  IconSparkle,
  IconX,
  Logo,
} from "./icons.js";
import {
  Meter,
  ModelStack,
  Toaster,
  fmtDuration,
  fmtClockTz,
  fmtDayTz,
  modelColor,
  modelLabel,
  sqlTime,
  toast,
  toneFor,
  useNow,
} from "./ui.js";
import { api, browserTimezone } from "./api.js";
import type { AuthSession, AuthUser, DashboardData, Me, WindowStat } from "./api.js";
import { Link, navigate, useRoute } from "./router.js";
import { AuthPage } from "./Auth.js";
import type { Route } from "./router.js";
import { AutopilotPage } from "./Autopilot.js";
import { HistoryPage } from "./History.js";
import { SettingsPage } from "./Settings.js";
import { DashboardExtras, LimitForecast } from "./DashboardExtras.js";
import { AlertsPage } from "./Alerts.js";

function pctText(pct: number | null): string {
  return pct === null ? "–" : String(Math.round(pct * 100));
}

/** Live countdown to `resetsAt`, falling back to the server's minute estimate. */
function ResetCountdown({ stat, fetchedAt }: { stat: WindowStat; fetchedAt: string }) {
  const now = useNow(1000);
  const target = Date.parse(stat.resetsAt);
  const ms = Number.isFinite(target) ? target - now : Date.parse(fetchedAt) + stat.minutesToReset * 60_000 - now;
  return <b className="tabular">{fmtDuration(ms)}</b>;
}

function Boot() {
  return (
    <div className="boot">
      <Logo size={28} />
      <span className="boot-bar" />
    </div>
  );
}

/**
 * Top level: the landing page at / is public; /signup and /login are the
 * sign-in screens; everything else is the dashboard. The dashboard opens for a
 * signed-in user or a guest (one-click path: a Claude account connected in
 * this browser without a Limitly login).
 */
export function App(): React.ReactElement {
  const route = useRoute();
  const [session, setSession] = useState<AuthSession | undefined>(undefined);

  useEffect(() => {
    api.authSession().then(setSession);
  }, []);

  const user = session?.user ?? null;
  const hasDashboard = !!user || !!session?.guest;
  const isAuthPage = route === "/login" || route === "/signup";
  // Signed-in users skip the landing and sign-in pages. Guests skip the landing
  // page but may open /signup or /login to save their account.
  const redirect: "/dashboard" | "/login" | null =
    session === undefined
      ? null
      : route === "/"
        ? hasDashboard ? "/dashboard" : null
        : isAuthPage
          ? user ? "/dashboard" : null
          : hasDashboard ? null : "/login";
  useEffect(() => {
    if (redirect) navigate(redirect, { replace: true });
  }, [redirect]);

  if (session === undefined || redirect) return <Boot />;
  if (route === "/") return <Landing />;
  if (isAuthPage) {
    return (
      <AuthPage
        key={route}
        mode={route === "/signup" ? "signup" : "login"}
        guest={session.guest}
        onAuthed={(u) => {
          setSession({ user: u, guest: false });
          navigate("/dashboard", { replace: true });
        }}
      />
    );
  }
  return <Dashboard user={user} route={route} />;
}

const SAVE_CARD_DISMISSED = "limitly.save-card-dismissed";

/**
 * Guests only: a dismissible offer to add an email + password. Not a wall; the
 * dashboard works the same without it.
 */
function SaveAccountCard() {
  const [hidden, setHidden] = useState(() => {
    try {
      return localStorage.getItem(SAVE_CARD_DISMISSED) === "1";
    } catch {
      return false;
    }
  });
  if (hidden) return null;
  const dismiss = () => {
    setHidden(true);
    try {
      localStorage.setItem(SAVE_CARD_DISMISSED, "1");
    } catch {
      /* storage unavailable: hidden until the next page load */
    }
  };
  return (
    <section className="card save-card" aria-label="Save your account">
      <div className="save-card-body">
        <h2>Save your account (email + password)</h2>
        <p className="muted small">
          This dashboard lives in this browser only. Add an email and password to open it from any browser or device.
          Your connected Claude account and history carry over.
        </p>
      </div>
      <div className="save-card-actions">
        <Link to="/signup" className="btn btn-primary">
          Save account
        </Link>
        <button type="button" className="btn btn-ghost" onClick={dismiss}>
          Not now
        </button>
      </div>
      <button type="button" className="save-card-close" aria-label="Dismiss" onClick={dismiss}>
        <IconX size={15} />
      </button>
    </section>
  );
}

function Dashboard({ user, route }: { user: AuthUser | null; route: Route }): React.ReactElement {
  const [me, setMe] = useState<Me | null>(null);

  const load = useCallback(async () => {
    try {
      setMe(await api.me());
    } catch {
      setMe({ connected: false, window_schedule_hour: null, snapshot: null, notifications: [] });
    }
  }, []);

  useEffect(() => {
    load();
    const t = setInterval(load, 60_000);
    return () => clearInterval(t);
  }, [load]);

  // First visit: adopt the browser's timezone so schedules and alerts use local time.
  const tzChecked = useRef(false);
  useEffect(() => {
    if (!me?.connected || tzChecked.current) return;
    tzChecked.current = true;
    const flag = "limitly.tz-set";
    let done = false;
    try {
      done = localStorage.getItem(flag) === "1";
    } catch {
      /* storage unavailable */
    }
    const tz = browserTimezone();
    if (!done && me.timezone === "UTC" && tz !== "UTC") {
      api
        .saveSettings({ timezone: tz })
        .then(() => {
          toast(`Timezone set to ${tz}`);
          load();
        })
        .catch(() => undefined);
    }
    try {
      localStorage.setItem(flag, "1");
    } catch {
      /* ignore */
    }
  }, [me, load]);

  if (me === null) return <Boot />;

  if (!me.connected) {
    // Step two after sign-up: connect a Claude account before anything else.
    return (
      <div className="dash">
        <Toaster />
        <header className="dash-header">
          <div className="dash-header-inner" style={{ justifyContent: "space-between" }}>
            <span className="brand">
              <Logo /> Limitly
            </span>
            <div className="dash-actions">
              {user ? (
                <>
                  <span className="muted small dash-user-email" title={user.email}>{user.email}</span>
                  <LogoutButton className="btn btn-ghost" />
                </>
              ) : (
                <Link to="/login" className="btn btn-ghost">
                  Log in
                </Link>
              )}
            </div>
          </div>
        </header>
        <main className="dash-main">
          <section className="connect-step">
            {user && <span className="step-tag">Step 2 of 2</span>}
            <h1>Connect your Claude account</h1>
            <p className="muted">
              Limitly reads your 5-hour and weekly usage through Claude's official sign-in. Read-only, encrypted at rest,
              and you can disconnect any time.
            </p>
            <ConnectClaude onConnected={load} />
          </section>
        </main>
      </div>
    );
  }

  const tz = me.timezone ?? browserTimezone();
  return (
    <div className="dash">
      <Toaster />
      <AppHeader me={me} user={user} route={route} onAccountsChanged={load} />
      <main className="dash-main">
        {!user && route === "/dashboard" && <SaveAccountCard />}
        {route === "/dashboard" && <Overview key={me.accountId} me={me} tz={tz} reload={load} />}
        {route === "/autopilot" && <AutopilotPage onChange={load} />}
        {route === "/history" && <HistoryPage tz={tz} />}
        {route === "/alerts" && <AlertsPage tz={tz} onRead={load} />}
        {route === "/settings" && <SettingsPage onChange={load} />}
      </main>
    </div>
  );
}

/* ---------- header: nav, unread badge, account switcher ---------- */

const NAV: Array<{ to: Route; label: string }> = [
  { to: "/dashboard", label: "Overview" },
  { to: "/autopilot", label: "Autopilot" },
  { to: "/history", label: "History" },
  { to: "/settings", label: "Settings" },
];

/** Ends the Limitly login (and this browser's account cookies), then returns to the landing page. */
function LogoutButton({ className, children }: { className: string; children?: React.ReactNode }) {
  return (
    <button
      type="button"
      className={className}
      onClick={async () => {
        await api.logout().catch(() => undefined);
        location.assign("/");
      }}
    >
      {children ?? "Log out"}
    </button>
  );
}

function AppHeader({
  me,
  user,
  route,
  onAccountsChanged,
}: {
  me: Me;
  user: AuthUser | null;
  route: Route;
  onAccountsChanged: () => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [accounts, setAccounts] = useState<Array<{ id: string; display_name: string | null; current: boolean }>>([]);
  const [adding, setAdding] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menuOpen) return;
    api.accounts().then((r) => setAccounts(r.accounts)).catch(() => undefined);
    const close = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
        setAdding(false);
      }
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [menuOpen]);

  const name = me.display_name || "your Claude account";
  return (
    <header className="dash-header">
      <div className="dash-header-inner">
        <Link to="/dashboard" className="brand">
          <Logo /> Limitly
        </Link>
        <nav className="dash-tabs" aria-label="Sections">
          {NAV.map((n) => (
            <Link key={n.to} to={n.to} className={"dash-tab" + (route === n.to ? " active" : "")}>
              {n.label}
            </Link>
          ))}
        </nav>
        <div className="dash-actions">
          <Link to="/alerts" className={"icon-btn" + (route === "/alerts" ? " active" : "")}>
            <IconBell size={17} />
            {(me.unread ?? 0) > 0 && <span className="badge">{Math.min(99, me.unread ?? 0)}</span>}
            <span className="sr-only">Alerts</span>
          </Link>
          <div className="acct" ref={menuRef}>
            <button
              type="button"
              className="chip chip-connected acct-btn"
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen((v) => !v)}
            >
              <span className="status-dot" /> <b>{name}</b>
            </button>
            {menuOpen && (
              <div className="menu" role="menu">
                <div className="menu-label">Connected accounts</div>
                {accounts.map((a) => (
                  <button
                    key={a.id}
                    role="menuitem"
                    className={"menu-item" + (a.current ? " current" : "")}
                    onClick={async () => {
                      if (a.current) return;
                      await api.switchAccount(a.id);
                      setMenuOpen(false);
                      toast("Switched account");
                      onAccountsChanged();
                    }}
                  >
                    <span className="status-dot" />
                    <span className="menu-name">{a.display_name || `Account ${a.id.slice(0, 6)}`}</span>
                    {a.current && <span className="menu-tag">current</span>}
                  </button>
                ))}
                {adding ? (
                  <div className="menu-connect">
                    <ConnectClaude
                      onConnected={() => {
                        setAdding(false);
                        setMenuOpen(false);
                        toast("Account connected");
                        onAccountsChanged();
                      }}
                    />
                  </div>
                ) : (
                  <button role="menuitem" className="menu-item" onClick={() => setAdding(true)}>
                    + Connect another account
                  </button>
                )}
                <div className="menu-sep" />
                {user ? (
                  <>
                    <div className="menu-label menu-user" title={user.email}>
                      {user.email}
                    </div>
                    <LogoutButton className="menu-item">
                      <IconLogOut size={15} /> Log out
                    </LogoutButton>
                  </>
                ) : (
                  <>
                    <div className="menu-label menu-user">Guest session · this browser only</div>
                    <Link to="/signup" className="menu-item">
                      Save account (email + password)
                    </Link>
                    <Link to="/login" className="menu-item">
                      Log in
                    </Link>
                  </>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
      <nav className="dash-tabs-mobile" aria-label="Sections">
        {NAV.map((n) => (
          <Link key={n.to} to={n.to} className={"dash-tab" + (route === n.to ? " active" : "")}>
            {n.label}
          </Link>
        ))}
      </nav>
    </header>
  );
}

/* ---------- overview ---------- */

const MODE_LABEL = { off: "Off", fixed: "Fixed schedule", autopilot: "Autopilot" } as const;

function Overview({ me, tz, reload }: { me: Me; tz: string; reload: () => void }) {
  const s = me.snapshot;
  const [dashboard, setDashboard] = useState<DashboardData | null>(null);
  const [extrasFailed, setExtrasFailed] = useState(false);
  useEffect(() => {
    let active = true;
    api.dashboard().then((result) => {
      if (active && result.accountId === me.accountId) {
        setDashboard(result);
        setExtrasFailed(false);
      }
    }).catch(() => {
      if (active) setExtrasFailed(true);
    });
    return () => { active = false; };
  }, [me]);
  const [busy, setBusy] = useState<"poll" | "start" | null>(null);
  const models = s?.fiveHour?.perModel ?? [];
  const windowActive = !!s?.fiveHour && Date.parse(s.fiveHour.resetsAt) > Date.now();
  const ap = me.autopilot;

  const refresh = async () => {
    setBusy("poll");
    try {
      await api.poll();
      toast("Usage refreshed");
    } catch (e) {
      toast(`Refresh failed: ${(e as Error).message}`, "error");
    } finally {
      setBusy(null);
      reload();
    }
  };
  const startNow = async () => {
    setBusy("start");
    try {
      await api.startNow();
      toast("Window started");
    } catch (e) {
      toast(`Couldn't start a window: ${(e as Error).message}`, "error");
    } finally {
      setBusy(null);
      reload();
    }
  };

  return (
    <>
      {me.health?.lastError && (
        <div className="banner banner-error">
          <IconAlert size={18} />
          <div>
            <strong>Usage fetch {me.health.lastError.kind} error</strong>
            <span> {me.health.lastError.message}</span>
            <span className="muted"> · {fmtClockTz(me.health.lastError.at, tz)}</span>
            {me.health.lastError.kind === "auth" && (
              <span className="muted"> (token refresh failed; reconnect if this persists)</span>
            )}
          </div>
        </div>
      )}

      {me.notifications.filter((n) => !n.read_at).length > 0 && (
        <div className="notifs">
          {me.notifications
            .filter((n) => !n.read_at)
            .slice(0, 3)
            .map((n) => (
              <div key={n.id} className="notif">
                <IconBell size={15} />
                <span>{n.message}</span>
                <span className="muted notif-time">{fmtClockTz(sqlTime(n.created_at), tz)}</span>
              </div>
            ))}
          <Link to="/alerts" className="notifs-more">
            See all alerts
          </Link>
        </div>
      )}
        <section className={"card autopilot-card" + (ap?.mode !== "off" ? " on" : "")}>
          <div className="card-head">
            <h2>
              <IconCalendarClock size={16} /> Autopilot
            </h2>
            <span className={"mode-pill mode-" + (ap?.mode ?? "off")}>{MODE_LABEL[ap?.mode ?? "off"]}</span>
          </div>
          {me.source === "local" ? (
            <p className="muted small">
              This account uses the local agent, so Limitly holds no Claude login and can't open windows for you
              from the server. Usage still updates from your machine.
            </p>
          ) : ap && ap.mode !== "off" ? (
            <div className="ap-summary">
              <div>
                <span className="muted small">Next window opens</span>
                <div className="ap-next">
                  {ap.next ? `${fmtDayTz(ap.next.scheduledFor, tz)}, ${fmtClockTz(ap.next.scheduledFor, tz)}` : "Nothing scheduled"}
                </div>
              </div>
              {ap.lastRun && (
                <p className="muted small">
                  Last run: {ap.lastRun.status} · {ap.lastRun.detail}
                </p>
              )}
            </div>
          ) : (
            <p className="muted small">
              Autopilot opens your 5-hour windows on a plan built around your workday, so resets land mid-day
              instead of mid-flow.
            </p>
          )}
          {me.source !== "local" && (
          <div className="card-actions">
            <Link to="/autopilot" className="btn btn-primary">
              {ap?.mode === "off" ? "Set up autopilot" : "Manage"}
            </Link>
            <button className="btn btn-ghost" onClick={startNow} disabled={busy !== null || windowActive} title={windowActive ? "A window is already running" : ""}>
              {busy === "start" ? "Starting…" : "Start a window now"}
            </button>
          </div>
          )}
        </section>


      <LimitForecast forecast={dashboard?.forecast} snapshot={s} tz={tz} />
      <div className="dash-grid">
        <section className={"card" + (s?.useItOrLoseIt ? " card-amber" : "")}>
          <div className="card-head">
            <h2>
              <IconClock size={16} /> 5-hour window
            </h2>
            {s?.fiveHour && windowActive && (
              <span className="reset-pill">
                resets in <ResetCountdown stat={s.fiveHour} fetchedAt={s.fetchedAt} />
                <span className="muted"> · {fmtClockTz(s.fiveHour.resetsAt, tz)}</span>
              </span>
            )}
          </div>
          {s?.fiveHour ? (
            <>
              <div className="num-row">
                <div className={`big-num tone-text-${toneFor(s.fiveHour.pct)}`}>
                  {windowActive ? pctText(s.fiveHour.pct) : "0"}
                  <span>%</span>
                </div>
                <div className="num-meta">
                  {windowActive
                    ? `${s.fiveHour.used}${s.fiveHour.limit ? ` / ${s.fiveHour.limit}` : ""} used`
                    : "No window running"}
                </div>
              </div>
              <Meter pct={windowActive ? s.fiveHour.pct : 0} size="lg" />
              <div className="card-foot">
                {windowActive && !s.useItOrLoseIt && s.fiveHour.pct !== null && s.fiveHour.pct < 1 && (
                  <span className="chip">
                    <IconGauge size={13} /> {Math.round((1 - s.fiveHour.pct) * 100)}% headroom before reset
                  </span>
                )}
                {s.useItOrLoseIt && (
                  <span className="chip chip-amber">
                    <IconAlert size={13} /> Use it or lose it: {Math.round((1 - (s.fiveHour.pct ?? 0)) * 100)}% expires at reset
                  </span>
                )}
              </div>
            </>
          ) : (
            <p className="empty">
              {me.source === "local"
                ? "No usage yet. Send Claude Code a message on the machine running the local agent."
                : "No usage data yet. The first poll runs shortly."}
            </p>
          )}
        </section>

        <section className="card">
          <div className="card-head">
            <h2>
              <IconCalendar size={16} /> Weekly limit
            </h2>
            {s?.weekly.resetsAt && <span className="muted xs">resets {fmtDayTz(s.weekly.resetsAt, tz)}</span>}
          </div>
          {s ? (
            <>
              <div className="num-row">
                <div className={`mid-num tone-text-${toneFor(s.weekly.pct)}`}>
                  {pctText(s.weekly.pct)}
                  <span>%</span>
                </div>
                <div className="num-meta">
                  {s.weekly.used}
                  {s.weekly.limit ? ` / ${s.weekly.limit}` : ""} used
                </div>
              </div>
              <Meter pct={s.weekly.pct} />
              {s.resetGrants && (
                <p className="muted small card-note">Reset grants: {s.resetGrants.eligible ? "eligible" : "not eligible"}</p>
              )}
            </>
          ) : (
            <p className="empty">{me.source === "local" ? "Waiting for your local agent." : "Waiting for the first poll."}</p>
          )}
        </section>

        <section className="card">
          <div className="card-head">
            <h2>
              <IconSparkle size={16} /> By model
            </h2>
            <span className="muted xs">current 5-hour window</span>
          </div>
          {models.length > 0 && windowActive ? (
            <ModelStack rows={models.map((m) => ({ label: modelLabel(m.model), color: modelColor(m.model), value: m.count }))} />
          ) : (
            <p className="empty">No model usage in this window yet.</p>
          )}
        </section>

      </div>

      <DashboardExtras data={dashboard} setData={setDashboard} snapshot={s} failed={extrasFailed} accountId={me.accountId} tz={tz} />

      {s?.fetchedAt && (
        <p className="dash-updated">
          Last updated {fmtClockTz(s.fetchedAt, tz)} ·{" "}
          <button className="link-btn" onClick={refresh} disabled={busy !== null}>
            {busy === "poll" ? "refreshing…" : "refresh now"}
          </button>
        </p>
      )}
    </>
  );
}
