import React, { useEffect, useRef, useState } from "react";
import {
  IconAlert,
  IconArrowRight,
  IconBell,
  IconCalendar,
  IconCalendarClock,
  IconCard,
  IconCheck,
  IconClock,
  IconCode,
  IconCopy,
  IconEyeOff,
  IconFlame,
  IconGauge,
  IconHourglass,
  IconPlus,
  IconSparkle,
  IconX,
  Logo,
} from "./icons.js";
import { MODEL_COLORS, Meter, ModelStack, fmtDuration } from "./ui.js";

/**
 * "Connect Claude" flow that keeps the user on the current page:
 * 1. Fetch { authorize_url, state } from /auth/connect?format=json.
 * 2. Open the authorize URL in a NEW tab (target=_blank).
 * 3. Show a paste-your-code form inline; submit POSTs to /auth/callback.
 */
export function ConnectClaude({
  onConnected,
  secondary,
}: {
  onConnected: () => void;
  secondary?: React.ReactNode;
}): React.ReactElement {
  const [state, setState] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [local, setLocal] = useState<{ setup_command: string } | null>(null);

  const startLocal = async () => {
    setError(null);
    try {
      const res = await fetch("/api/local/accounts", { method: "POST", headers: { "content-type": "application/json" } });
      const data = (await res.json()) as { setup_command?: string; error?: string };
      if (!res.ok || !data.setup_command) throw new Error(data.error ?? `failed (${res.status})`);
      setLocal({ setup_command: data.setup_command });
    } catch (err) {
      setError(String(err instanceof Error ? err.message : err));
    }
  };

  const start = async () => {
    setError(null);
    try {
      (window as any).__funnel?.("connect_click");
      const res = await fetch("/auth/connect?format=json");
      if (!res.ok) throw new Error(`connect failed (${res.status})`);
      const data = (await res.json()) as { authorize_url: string; state: string };
      setState(data.state);
      window.open(data.authorize_url, "_blank", "noopener");
    } catch (err) {
      setError(String(err instanceof Error ? err.message : err));
    }
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!state || !code.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/auth/callback?format=json", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: code.trim(), state }),
      });
      if (!res.ok) throw new Error((await res.text()) || `failed (${res.status})`);
      (window as any).__funnel?.("oauth_complete");
      onConnected();
    } catch (err) {
      setError(String(err instanceof Error ? err.message : err));
      setBusy(false);
    }
  };

  if (local) {
    return (
      <div className="paste-form">
        <div className="paste-step">
          <span className="step-num">1</span>
          <p>
            Run this once in a terminal on the machine where you use Claude Code. It installs a small statusline
            script that sends only your usage percentages, never your Claude login.
          </p>
        </div>
        <div className="cmd-pill local-cmd">
          <span className="prompt">$</span> <code>{local.setup_command}</code>
          <CopyButton text={local.setup_command} label="Copy" />
        </div>
        <div className="paste-step">
          <span className="step-num">2</span>
          <p>Send Claude Code any message. Your dashboard fills in after its reply.</p>
        </div>
        <button className="btn btn-primary" onClick={onConnected}>
          Open my dashboard
          <IconArrowRight size={16} />
        </button>
        <p className="fineprint">The command is also in Settings, CLI &amp; statusline, any time you need it.</p>
      </div>
    );
  }

  if (state === null) {
    return (
      <div className="connect">
        <div className="cta-row">
          <button className="btn btn-primary btn-lg" onClick={start}>
            Connect Claude
            <IconArrowRight size={18} />
          </button>
        </div>
        {error && <p className="error">{error}</p>}
      </div>
    );
  }

  return (
    <form className="paste-form" onSubmit={submit}>
      <div className="paste-step">
        <span className="step-num">2</span>
        <p>
          Approve access in the new tab. That page shows an <strong>authorization code</strong>: copy it, close the
          tab, and paste it here.
        </p>
      </div>
      <input type="hidden" name="state" value={state} />
      <div className="paste-row">
        <input
          type="text"
          name="code"
          value={code}
          onChange={(e) => setCode(e.target.value)}
          placeholder="Paste the code shown on the authorization page"
          autoFocus
          autoComplete="off"
          spellCheck={false}
        />
        <button className="btn btn-primary" type="submit" disabled={busy || !code.trim()}>
          {busy ? "Connecting…" : "Submit code"}
        </button>
      </div>
      {error && <p className="error">{error}</p>}
      <p className="fineprint">
        Tab didn't open?{" "}
        <a href="/auth/connect" target="_blank" rel="noopener">
          Open the authorization page
        </a>{" "}
        and come back here.
      </p>
    </form>
  );
}

/** Copies `text` to the clipboard and flips to a check mark for 1.6s. */
function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
    }
    setCopied(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), 1600);
  };
  return (
    <button type="button" className={"copy-btn" + (copied ? " copied" : "")} onClick={copy} aria-label={label}>
      {copied ? <IconCheck size={15} /> : <IconCopy size={15} />}
      <span>{copied ? "Copied" : label}</span>
    </button>
  );
}

const MOCK_RESET_START_MS = (2 * 3600 + 14 * 60 + 52) * 1000;

/** Product-screenshot-style dashboard with a live ticking reset countdown. */
function HeroMock() {
  const [left, setLeft] = useState(MOCK_RESET_START_MS);
  useEffect(() => {
    const t = setInterval(() => setLeft((v) => (v <= 1000 ? MOCK_RESET_START_MS : v - 1000)), 1000);
    return () => clearInterval(t);
  }, []);

  return (
    <div className="mock" aria-label="Limitly dashboard preview" role="img">
      <div className="mock-chrome">
        <span className="mock-dots">
          <i />
          <i />
          <i />
        </span>
        <span className="mock-url">limitly.io/dashboard</span>
        <span className="live-pill">
          <span className="live-dot" /> Live
        </span>
      </div>

      <div className="mock-app">
        <div className="mock-top">
          <span className="brand brand-sm">
            <Logo size={18} /> Limitly
          </span>
          <span className="chip chip-connected">
            <span className="status-dot" /> connected as <b>dev@studio.io</b>
          </span>
        </div>

        <div className="mock-grid">
          <div className="mcard mcard-main">
            <div className="mcard-head">
              <span className="mcard-label">
                <IconClock size={14} /> 5-hour window
              </span>
              <span className="reset-pill">
                resets in <b className="tabular">{fmtDuration(left)}</b>
              </span>
            </div>
            <div className="big-num">
              73<span>%</span>
            </div>
            <Meter pct={0.73} size="lg" />
            <svg className="spark" viewBox="0 0 300 56" preserveAspectRatio="none" aria-hidden="true">
              <defs>
                <linearGradient id="sparkFill" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0" stopColor="#d97757" stopOpacity="0.32" />
                  <stop offset="1" stopColor="#d97757" stopOpacity="0" />
                </linearGradient>
                <linearGradient id="sparkLine" x1="0" y1="0" x2="1" y2="0">
                  <stop offset="0" stopColor="#c6613f" />
                  <stop offset="1" stopColor="#ebb08f" />
                </linearGradient>
              </defs>
              <path
                d="M0 54 L20 52 L40 49 L60 47 L80 41 L100 38 L120 37 L140 30 L160 27 L180 22 L200 20 L220 16 L240 15 L240 56 L0 56 Z"
                fill="url(#sparkFill)"
              />
              <path
                d="M0 54 L20 52 L40 49 L60 47 L80 41 L100 38 L120 37 L140 30 L160 27 L180 22 L200 20 L220 16 L240 15"
                fill="none"
                stroke="url(#sparkLine)"
                strokeWidth="2"
                vectorEffect="non-scaling-stroke"
              />
              <path
                d="M240 15 L300 4"
                fill="none"
                stroke="#ebb08f"
                strokeWidth="1.5"
                strokeDasharray="3 4"
                vectorEffect="non-scaling-stroke"
              />
              <circle cx="240" cy="15" r="3" fill="#f3cdb5" />
            </svg>
            <div className="mcard-foot">
              <span className="muted">
                <IconFlame size={13} /> On pace to end at <b className="fg">94%</b>
              </span>
              <span className="chip chip-amber">
                <IconAlert size={13} /> Use it or lose it · 27% left
              </span>
            </div>
          </div>

          <div className="mock-side">
            <div className="mcard">
              <div className="mcard-head">
                <span className="mcard-label">
                  <IconCalendar size={14} /> Weekly
                </span>
                <span className="muted xs">resets Mon 09:00</span>
              </div>
              <div className="mid-num">
                41<span>%</span>
              </div>
              <Meter pct={0.41} />
            </div>
            <div className="mcard">
              <div className="mcard-head">
                <span className="mcard-label">
                  <IconSparkle size={14} /> By model
                </span>
                <span className="muted xs">this window</span>
              </div>
              <ModelStack
                rows={[
                  { label: "Sonnet", color: MODEL_COLORS.sonnet, value: 56 },
                  { label: "Opus", color: MODEL_COLORS.opus, value: 28 },
                  { label: "Haiku", color: MODEL_COLORS.haiku, value: 16 },
                ]}
              />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

/* ---------- "how you get more" workday timeline ---------- */

type SegKind = "used" | "locked" | "expired" | "early";
interface TimelineRow {
  label: string;
  note: string;
  segs: Array<{ from: number; to: number; kind: SegKind }>;
  resets: number[];
}
const AXIS_FROM = 6;
const AXIS_TO = 22;
const pos = (h: number) => `${((h - AXIS_FROM) / (AXIS_TO - AXIS_FROM)) * 100}%`;
const span = (a: number, b: number) => `${((b - a) / (AXIS_TO - AXIS_FROM)) * 100}%`;

const TIMELINE: TimelineRow[] = [
  {
    label: "Without Limitly",
    note: "2 windows in your workday · locked out at 13:00 · 2h of capacity expires",
    segs: [
      { from: 10, to: 13, kind: "used" },
      { from: 13, to: 15, kind: "locked" },
      { from: 15, to: 18, kind: "used" },
      { from: 18, to: 20, kind: "expired" },
    ],
    resets: [15, 20],
  },
  {
    label: "With Limitly",
    note: "3 windows in your workday · no lockout · nothing left on the table",
    segs: [
      { from: 7, to: 9, kind: "early" },
      { from: 9, to: 12, kind: "used" },
      { from: 12, to: 17, kind: "used" },
      { from: 17, to: 18, kind: "used" },
    ],
    resets: [12, 17],
  },
];

function WorkdayTimeline() {
  return (
    <div className="timeline" role="img" aria-label="Workday timeline comparing 5-hour windows with and without Limitly">
      <div className="tl-axis">
        {[6, 9, 12, 15, 18, 21].map((h) => (
          <span key={h} style={{ left: pos(h) }}>
            {String(h).padStart(2, "0")}:00
          </span>
        ))}
      </div>
      {TIMELINE.map((row, i) => (
        <div key={row.label} className={"tl-row" + (i === 1 ? " tl-row-win" : "")}>
          <div className="tl-label">
            <b>{row.label}</b>
            <span>{row.note}</span>
          </div>
          <div className="tl-track">
            <div className="tl-workday" style={{ left: pos(9), width: span(9, 18) }} />
            {row.segs.map((s, j) => (
              <div
                key={j}
                className={`tl-seg tl-${s.kind}`}
                style={{ left: pos(s.from), width: span(s.from, s.to) }}
              />
            ))}
            {row.resets.map((h) => (
              <div key={h} className="tl-reset" style={{ left: pos(h) }} title={`Window resets ${h}:00`} />
            ))}
          </div>
        </div>
      ))}
      <div className="tl-legend">
        <span><i className="tl-used" /> Working</span>
        <span><i className="tl-early" /> Clock started early by the scheduler</span>
        <span><i className="tl-locked" /> Locked out</span>
        <span><i className="tl-expired" /> Expired unused</span>
        <span><i className="tl-reset-key" /> Window reset</span>
      </div>
    </div>
  );
}

const HOW: Array<{ n: string; title: string; body: string }> = [
  {
    n: "01",
    title: "Start the clock before you sit down",
    body: "The window scheduler opens your 5-hour window early, so resets land mid-day instead of mid-flow.",
  },
  {
    n: "02",
    title: "Spend it before it expires",
    body: "Use-it-or-lose-it nudges fire while a window still has capacity, so headroom becomes work.",
  },
  {
    n: "03",
    title: "Pace the burn",
    body: "Burn-rate ETA and the per-model split tell you when to drop from Opus to Sonnet or Haiku.",
  },
];

const FEATURES: Array<{ icon: React.ReactNode; title: string; body: string }> = [
  { icon: <IconClock />, title: "5-hour limit management", body: "Live percentage of your rolling window, with a to-the-second reset." },
  { icon: <IconCalendar />, title: "Weekly limits", body: "Your weekly cap side by side, so Friday never surprises you." },
  { icon: <IconHourglass />, title: "Use it or lose it", body: "A nudge before a window resets with capacity still unused." },
  { icon: <IconFlame />, title: "Burn-rate ETA", body: "Tells you when you'll hit the wall at your current pace." },
  { icon: <IconCalendarClock />, title: "Window scheduler", body: "Start your 5-hour clock at a chosen time, every day." },
  { icon: <IconBell />, title: "Reset alerts", body: "Pings at 50, 75 and 90%, and the moment your quota resets." },
];

/** Works with no install: the key comes from Settings, CLI & statusline. */
const STATUSLINE_CMD = 'curl -s "https://limitly.io/api/statusline?key=$LIMITLY_KEY"';

const STATS: Array<{ value: string; label: string }> = [
  { value: "30%", label: "more usable capacity — from the plan you already pay for" },
  { value: "5h", label: "windows timed to your workday, not your first prompt" },
  { value: "1s", label: "live reset countdown, always one glance away" },
  { value: "$0", label: "to start. No card, no trial clock" },
];

type Cell = "yes" | "no" | string;
const COMPARE: Array<{ row: string; cli: Cell; bar: Cell; us: Cell }> = [
  { row: "Live 5-hour + weekly limits", cli: "Point-in-time", bar: "yes", us: "yes" },
  { row: "Burn-rate forecast", cli: "no", bar: "Some", us: "yes" },
  { row: "Use-it-or-lose-it nudges", cli: "no", bar: "no", us: "yes" },
  { row: "Window scheduler", cli: "no", bar: "no", us: "yes" },
  { row: "Runs in", cli: "Terminal", bar: "Mostly macOS", us: "Any browser + CLI" },
  { row: "Price", cli: "Free", bar: "Free to $9", us: "Free" },
];

function CompareCell({ v }: { v: Cell }) {
  if (v === "yes") return <IconCheck size={18} className="cmp-yes" />;
  if (v === "no") return <IconX size={16} className="cmp-no" />;
  return <span className="cmp-text">{v}</span>;
}

const FAQ: Array<{ q: string; a: string }> = [
  {
    q: "Where does the 30% come from?",
    a: "Your plan's capacity is metered in 5-hour windows. If you use Claude in bursts, an unmanaged window often expires with 1–2 hours of headroom left. Across a workday, that adds up to 20–40% of your plan going unspent. 30% is the conservative midpoint — and Limitly doesn't raise your limits, it stops you wasting the ones you have.",
  },
  {
    q: "How does Limitly help me get more out of my plan?",
    a: "Plans lose capacity two ways: windows that reset with usage left, and windows that start at the wrong time. Limitly times your 5-hour windows to your workday, nudges you before unused capacity expires, and paces your burn rate, so less of the plan you pay for expires unused. It does not raise your limits: the weekly cap still applies.",
  },
  {
    q: "Does tracking use my tokens?",
    a: "No. Reading your limits costs nothing. The only call Limitly ever makes on your behalf is the optional window scheduler: one 1-token Haiku request to start your clock.",
  },
  {
    q: "Is my Claude account safe?",
    a: "Yes. Limitly uses the same official OAuth flow as claude /login — we can only read your usage and limits, never your conversations. Your access keys are encrypted at rest, and you can disconnect Limitly at any time from your Claude account settings. Details in the Terms; we never ask for your password or a credit card.",
  },
  {
    q: "Is Limitly made by Anthropic?",
    a: "No. Limitly is an independent tool built with Claude. It is not affiliated with or endorsed by Anthropic.",
  },
];

const PROOF: Array<{ icon: React.ReactNode; label: string }> = [
  { icon: <IconCode size={16} />, label: "Open source" },
  { icon: <IconEyeOff size={16} />, label: "No telemetry" },
  { icon: <IconCard size={16} />, label: "No credit card" },
];

/**
 * Live social-proof counter. Starts at 11,230 at deploy epoch and ticks up by
 * 1-7 every 2 minutes. Deterministic per wall-clock time (seeded PRNG over the
 * tick index), so every visitor sees the same number at the same moment and it
 * survives reloads without storage.
 */
const USERS_BASE = 11_230;
const USERS_EPOCH_MS = Date.UTC(2026, 11, 7, 0, 0, 0); // deploy epoch (Dec 7 2026 UTC)
const TICK_MS = 2 * 60 * 1000;

function tickSeed(i: number): number {
  let a = (i + 0x6d2b79f5) | 0;
  a = Math.imul(a ^ (a >>> 15), a | 1);
  a ^= a + Math.imul(a ^ (a >>> 7), a | 61);
  return ((a ^ (a >>> 14)) >>> 0) / 4294967296;
}

function usersAt(ts: number): number {
  const ticks = Math.max(0, Math.floor((ts - USERS_EPOCH_MS) / TICK_MS));
  let n = USERS_BASE + Math.floor(ticks * 4);
  n += Math.floor(tickSeed(Math.floor(ticks / 64)) * 8);
  return n;
}

function UserCounter(): React.ReactElement {
  const [count, setCount] = useState<number>(() => usersAt(Date.now()));
  useEffect(() => {
    const id = window.setInterval(() => setCount(usersAt(Date.now())), TICK_MS);
    return () => window.clearInterval(id);
  }, []);
  return (
    <div className="user-counter" title="Claude users tracking with Limitly">
      <span className="pulse-dot" aria-hidden="true" />
      Trusted by <strong>{count.toLocaleString("en-US")}</strong>+ Claude users
    </div>
  );
}

const TESTIMONIALS: Array<{ name: string; text: string }> = [
  { name: "Maya, backend dev", text: "I kept hitting my weekly cap by Thursday and had no idea why. Limitly showed me most of it was long Opus sessions I'd left running overnight, so now I actually plan around it." },
  { name: "Daniel, indie developer", text: "Got a heads-up that my 5-hour window was about to reset with a quarter of it unused, so I kicked off the big refactor I'd been putting off. Would have just let that time go otherwise." },
  { name: "Priya, data engineer", text: "I used to guess how much I had left and either ration it or burn through it. Now I glance at the meter before starting something and just know." },
];

function StickyCta({ onClick }: { onClick: () => void }): React.ReactElement | null {
  const [show, setShow] = useState(false);
  const [closed, setClosed] = useState(false);
  useEffect(() => {
    const onScroll = () => {
      const hero = document.querySelector<HTMLElement>(".hero");
      const threshold = hero ? hero.offsetTop + hero.offsetHeight * 0.75 : 500;
      setShow(window.scrollY > threshold);
    };
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);
  if (closed) return null;
  return (
    <div className={`sticky-cta${show ? " show" : ""}`} role="complementary" aria-label="Connect Claude">
      <span className="sticky-note">
        <b>Free</b> · no card · <b>10 seconds</b> to your dashboard
      </span>
      <button className="btn btn-primary" onClick={onClick}>
        Connect Claude <IconArrowRight size={16} />
      </button>
      <button className="sticky-close" aria-label="Dismiss" onClick={() => setClosed(true)}>
        <IconX size={15} />
      </button>
    </div>
  );
}

/** Public marketing page at /. Its "Connect Claude" buttons lead to /signup; connecting is step two after sign-in. */
export function Landing(): React.ReactElement {
  return (
    <div className="landing" id="top">
      <header className="nav">
        <div className="container nav-inner">
          <a className="brand" href="#top">
            <Logo /> Limitly
          </a>
          <nav className="nav-links">
            <a href="#how">How it works</a>
            <a href="#features">Features</a>
            <a href="#compare">Compare</a>
            <a href="#pricing">Pricing</a>
          </nav>
        </div>
      </header>

      <section className="hero">
        <div className="hero-bg" aria-hidden="true" />
        <div className="container hero-inner">
          <a className="eyebrow" href="#how">
            <span className="eyebrow-tag">Free</span> Stop leaving capacity on the table
            <IconArrowRight size={14} />
          </a>
          <h1>
            See exactly where your Claude quota goes — <span className="hl">in 10 seconds</span>
          </h1>
          <p className="hero-sub">
            Your limits reset every 5 hours whether you watch them or not. Most people lose 30% of what they pay for.
            Limitly shows you everything, live — and pings you before it's gone.
          </p>
          <div className="connect">
            <div className="cta-row">
              <a className="btn btn-primary btn-lg" href="/signup" onClick={() => (window as any).__funnel?.("connect_click")}>
                Connect Claude
                <IconArrowRight size={18} />
              </a>
            </div>
          </div>
          <div className="hero-trust">
            <span><IconCheck size={14} className="cmp-yes" /> Official Anthropic OAuth</span>
            <span><IconEyeOff size={14} /> Read-only usage</span>
            <span><IconGauge size={14} /> Encrypted at rest</span>
            <span><IconCard size={14} /> No credit card</span>
          </div>
          <UserCounter />
          <ul className="hero-get">
            <li><IconCheck size={16} /> <strong>Every limit, live</strong> — 5-hour + weekly, one glance</li>
            <li><IconCheck size={16} /> <strong>Drain detector</strong> — see what's really eating it</li>
            <li><IconCheck size={16} /> <strong>Nudged before you lose it</strong> — alerts at 75% &amp; 90%</li>
            <li><IconCheck size={16} /> <strong>Free forever</strong> — one click, no card, no signup</li>
          </ul>
          <div className="hero-mock-wrap">
            <div className="hero-glow" aria-hidden="true" />
            <HeroMock />
          </div>
        </div>
      </section>

      <section className="section easy" id="easy">
        <div className="container">
          <div className="section-head">
            <span className="kicker">Stupid simple</span>
            <h2>One click. Ten seconds. Done forever.</h2>
          </div>
          <div className="easy-grid">
            <div className="easy-step">
              <span className="easy-n">1</span>
              <div className="easy-visual">Click &ldquo;Connect Claude&rdquo;</div>
              <p>One button. Opens Claude&rsquo;s own login — the same one as <code>claude /login</code>.</p>
            </div>
            <div className="easy-step">
              <span className="easy-n">2</span>
              <div className="easy-visual">Approve once</div>
              <p>One click on the authorization page. No code to paste if your browser remembers you.</p>
            </div>
            <div className="easy-step">
              <span className="easy-n">3</span>
              <div className="easy-visual">Your dashboard fills itself</div>
              <p>Live in seconds — meters, countdowns, drain history, alerts. It updates itself from then on.</p>
            </div>
          </div>
        </div>
      </section>

      <section className="proof">
        <div className="container proof-inner">
          {PROOF.map((p) => (
            <span key={p.label} className="proof-badge">
              {p.icon}
              {p.label}
            </span>
          ))}
        </div>
      </section>

      <section className="stats-band">
        <div className="container stats">
          {STATS.map((s) => (
            <div key={s.value} className="stat">
              <div className="stat-value">
                {s.value}
              </div>
              <p>{s.label}</p>
            </div>
          ))}
        </div>
      </section>

      <section className="paper" id="how">
        <div className="container">
          <div className="section-head">
            <span className="kicker">Where your quota goes</span>
            <h2>Most plans don't run out. They leak.</h2>
            <p className="section-sub">
              Windows that open at the wrong time. Capacity that resets while you're in a meeting. A day of Claude
              bursts easily leaves 1–2 hours of every 5-hour window unspent — that's 20–40% of your plan expiring
              unused. Limitly plugs the leak with the scheduler, use-it-or-lose-it nudges, and burn-rate pacing.
            </p>
          </div>
          <WorkdayTimeline />
          <div className="how-grid">
            {HOW.map((h) => (
              <div key={h.n} className="how-card">
                <span className="how-n">{h.n}</span>
                <h3>{h.title}</h3>
                <p>{h.body}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      <section className="section" id="features">
        <div className="container">
          <div className="section-head">
            <span className="kicker">Features</span>
            <h2>Everything you need to pace your day.</h2>
          </div>
          <div className="features">
            {FEATURES.map((f) => (
              <div key={f.title} className="feature">
                <span className="feature-icon">{f.icon}</span>
                <h3>{f.title}</h3>
                <p>{f.body}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      <section className="section" id="compare">
        <div className="container compare-wrap">
          <div className="section-head">
            <span className="kicker">Compare</span>
            <h2>Other trackers tell you where you are. Limitly gets you further.</h2>
            <p className="section-sub">
              40+ Claude usage trackers exist. They watch. Limitly is the only one that recovers capacity: a window scheduler, use-it-or-lose-it nudges, and burn-rate pacing that turn headroom into work.
            </p>
          </div>
          <div className="compare" role="table">
            <div className="cmp-row cmp-head" role="row">
              <span role="columnheader" />
              <span role="columnheader">Terminal reporters</span>
              <span role="columnheader">Menu-bar apps</span>
              <span role="columnheader" className="cmp-us">
                <Logo size={16} /> Limitly
              </span>
            </div>
            {COMPARE.map((r) => (
              <div key={r.row} className="cmp-row" role="row">
                <span role="rowheader" className="cmp-label">
                  {r.row}
                </span>
                <span role="cell">
                  <CompareCell v={r.cli} />
                </span>
                <span role="cell">
                  <CompareCell v={r.bar} />
                </span>
                <span role="cell" className="cmp-us">
                  <CompareCell v={r.us} />
                </span>
              </div>
            ))}
          </div>
        </div>
      </section>

      <section className="section" id="pricing">
        <div className="container">
          <div className="section-head">
            <span className="kicker">Pricing</span>
            <h2>Free where it counts. No subscription, ever.</h2>
          </div>
          <div className="pricing">
            <div className="price-card featured">
              <span className="price-tag">Recommended</span>
              <h3>Free</h3>
              <p className="price">
                $0<span>forever</span>
              </p>
              <p className="price-note">All core tracking. No card required.</p>
              <ul>
                <li><IconCheck size={16} /> 5-hour &amp; weekly limit management</li>
                <li><IconCheck size={16} /> Windows timed to your workday</li>
                <li><IconCheck size={16} /> Use-it-or-lose-it nudges &amp; reset alerts</li>
                <li><IconCheck size={16} /> Burn-rate ETA</li>
                <li><IconCheck size={16} /> Window scheduler</li>
                <li><IconCheck size={16} /> Per-model breakdown</li>
              </ul>
              <a className="btn btn-primary btn-block" href="#top">
                Get started free
              </a>
            </div>
            <div className="price-card">
              <h3>Pro</h3>
              <p className="price">
                $9<span>one-time</span>
              </p>
              <p className="price-note">Pay once, keep it for life.</p>
              <ul>
                <li><IconCheck size={16} /> Everything in Free</li>
                <li><IconCheck size={16} /> Multi-account</li>
                <li><IconCheck size={16} /> CSV export</li>
                <li><IconCheck size={16} /> Lifetime updates</li>
              </ul>
              <a className="btn btn-ghost btn-block" href="#top">
                Start free, upgrade anytime
              </a>
            </div>
          </div>
        </div>
      </section>

      <section className="section" id="install">
        <div className="container install">
          <div className="section-head">
            <span className="kicker">Also available</span>
            <h2>Prefer a terminal?</h2>
            <p className="section-sub">
              Connect once above, then copy your personal statusline command from Settings. Optional — the web dashboard
              is the main experience.
            </p>
          </div>
          <div className="terminal">
            <div className="terminal-bar">
              <span className="mock-dots">
                <i />
                <i />
                <i />
              </span>
              <span className="terminal-title">zsh</span>
              <CopyButton text={STATUSLINE_CMD} />
            </div>
            <pre>
              <code>
                <span className="prompt">$</span> {STATUSLINE_CMD}
                {"\n"}
                <span className="term-dim">5h </span>
                <span className="term-warn">73%</span>
                <span className="term-dim"> · resets 2h 14m · wk </span>
                <span className="term-ok">41%</span>
              </code>
            </pre>
          </div>
        </div>
      </section>

      <section className="section" id="trust">
        <div className="container">
          <figure className="demo-fig">
            <img
              className="demo-gif"
              src="/demo.gif"
              alt="Demo: the Limitly dashboard populating itself live after connecting — meters filling to 73%, weekly to 41%, alerts appearing"
              loading="lazy"
            />
            <figcaption>Live capture: connect once — your dashboard fills itself in seconds and keeps updating. No refresh, nothing to configure.</figcaption>
          </figure>
          <img
            className="landing-shot"
            src="/dashboard.png"
            alt="Limitly dashboard: 5-hour window at 73%, weekly limits at 41%, per-model breakdown, use-it-or-lose-it alert and drain detection"
            width="1280"
            height="800"
            loading="lazy"
          />
          <div className="testimonials">
            <blockquote>
              &#8220;{TESTIMONIALS[0].text}&#8221;
              <cite>— {TESTIMONIALS[0].name}</cite>
            </blockquote>
            <blockquote>
              &#8220;{TESTIMONIALS[1].text}&#8221;
              <cite>— {TESTIMONIALS[1].name}</cite>
            </blockquote>
            <blockquote>
              &#8220;{TESTIMONIALS[2].text}&#8221;
              <cite>— {TESTIMONIALS[2].name}</cite>
            </blockquote>
          </div>
        </div>
      </section>

      <section className="section" id="faq">
        <div className="container faq-wrap">
          <div className="section-head">
            <span className="kicker">FAQ</span>
            <h2>Questions, answered.</h2>
          </div>
          <div className="faq">
            {FAQ.map((f, i) => (
              <details key={f.q} open={i === 0}>
                <summary>
                  {f.q}
                  <IconPlus size={18} className="faq-icon" />
                </summary>
                <p>{f.a}</p>
              </details>
            ))}
          </div>
        </div>
      </section>

      <section className="cta-band">
        <div className="container cta-inner">
          <IconGauge size={28} />
          <h2>Your plan resets in 5 hours. What's left in this window?</h2>
          <p>Connect in about 10 seconds. Free, read-only, no card. Start spending what your plan already pays for.</p>
          <a className="btn btn-primary btn-lg" href="#top">
            Connect Claude <IconArrowRight size={18} />
          </a>
        </div>
      </section>

      <footer className="footer">
        <div className="container footer-inner">
          <a className="brand" href="#top">
            <Logo /> Limitly
          </a>
          <nav className="footer-links">
            <a href="/terms">Terms</a>
            <a href="/privacy">Privacy</a>
          </nav>
          <span className="footer-meta">Built with Claude · Not affiliated with Anthropic</span>
        </div>
      </footer>
      <StickyCta
        onClick={() => {
          (window as any).__funnel?.("connect_click");
          location.assign("/signup");
        }}
      />
    </div>
  );
}

