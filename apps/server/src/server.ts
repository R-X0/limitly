/**
 * Express server: OAuth flow, dashboard API, statusline endpoint, and the
 * two schedulers (usage polling every POLL_MINUTES, window-start pings every
 * minute).
 *
 * Env:
 *   PORT                 (default 3000)
 *   DATABASE_PATH        (default ./data/claude-usage.db)
 *   BASE_URL            public origin, e.g. https://usage.example.com
 *   OAUTH_REDIRECT_URI   override (default Claude's official
 *                       https://platform.claude.com/oauth/code/callback — the
 *                       platform code flow: the user pastes the code shown on
 *                       that page back into this app)
 *   POLL_MINUTES        usage poll interval per account (default 10)
 */
import express from "express";
import path from "node:path";
import { mkdirSync } from "node:fs";
import { randomBytes } from "node:crypto";
import {
  Store,
  buildAuthorizeUrl,
  exchangeCode,
  generatePkce,
  DEFAULT_REDIRECT_URI,
  fetchUsage,
  fetchProfile,
  seatAdvice,
  modelCategory,
  statusline,
  detectReset,
  startWindow,
  rescueMessages,
  UsageFetchError,
} from "@claude-usage/core";
import type { RawUsage } from "@claude-usage/core";
import { startSchedulers } from "./scheduler.js";
import { spawn } from "node:child_process";

const PORT = Number(process.env.PORT ?? 3000);
const DATABASE_PATH = process.env.DATABASE_PATH ?? path.join(process.cwd(), "data", "claude-usage.db");
mkdirSync(path.dirname(DATABASE_PATH), { recursive: true });
const BASE_URL = process.env.BASE_URL ?? `http://localhost:${PORT}`;
// Claude only supports its official redirect for the code flow; the user pastes
// the code displayed at that page back here. Do NOT point this at localhost.
const REDIRECT_URI = process.env.OAUTH_REDIRECT_URI ?? DEFAULT_REDIRECT_URI;

const store = new Store(DATABASE_PATH);

// In-memory PKCE state (code_verifier ↔ state). Single-process is fine for v1.
// Entries expire after 15 minutes so abandoned connects don't grow the map forever.
const pendingFlows = new Map<string, { code_verifier: string; redirect_uri: string; createdAt: number; source: string | null; workspaceId: string | null }>();
const FLOW_TTL_MS = 15 * 60_000;

/** Attribution for the connect flow: explicit ?utm_source= wins, else referrer host. */
function connectSource(req: express.Request): string | null {
  const utm = String(req.query.utm_source ?? "").trim();
  if (utm) return utm.slice(0, 100);
  const ref = String(req.headers.referer ?? "");
  try { return ref ? new URL(ref).host.slice(0, 100) : null; } catch { return null; }
}

// Team dashboard admin key: when set, the multi-account/team endpoints require it
// (?key= or x-admin-key header). When unset, preserve the original open behavior.
// ANALYTICS_TOKEN (prod compatibility) is also accepted, incl. x-analytics-token.
const TEAM_ADMIN_KEY = process.env.TEAM_ADMIN_KEY ?? "";
const ANALYTICS_TOKEN = process.env.ANALYTICS_TOKEN ?? "";
function teamAuthed(req: express.Request): boolean {
  const key = String(req.query.key ?? req.headers["x-admin-key"] ?? req.headers["x-analytics-token"] ?? "");
  if (TEAM_ADMIN_KEY && key === TEAM_ADMIN_KEY) return true;
  if (ANALYTICS_TOKEN && key === ANALYTICS_TOKEN) return true;
  if (store.getWorkspaceByKey(key)) return true; // workspace admin key
  return !TEAM_ADMIN_KEY && !ANALYTICS_TOKEN;
}
/** Workspace whose admin key is on this request (null = superadmin/personal). */
function workspaceFor(req: express.Request) {
  const key = String(req.query.key ?? req.headers["x-admin-key"] ?? req.headers["x-analytics-token"] ?? "");
  return store.getWorkspaceByKey(key);
}

// Trivial signed-cookie session: cookie value "<accountId>.<hmac>".
import { createHmac, timingSafeEqual } from "node:crypto";
const SESSION_SECRET = process.env.SESSION_SECRET ?? randomBytes(32).toString("hex");

function sign(accountId: string): string {
  return `${accountId}.${createHmac("sha256", SESSION_SECRET).update(accountId).digest("hex")}`;
}
function verify(cookie: string | undefined): string | null {
  if (!cookie) return null;
  const idx = cookie.lastIndexOf(".");
  if (idx < 0) return null;
  const id = cookie.slice(0, idx);
  const expected = sign(id);
  if (expected.length !== cookie.length) return null;
  return timingSafeEqual(Buffer.from(expected), Buffer.from(cookie)) ? id : null;
}

const app = express();
app.use(express.json({ limit: "4mb" }));

// ---- analytics: anonymous session cookie + pageview tracking ----
// Registered BEFORE express.static so the landing page (served statically at /)
// is tracked too, not just explicit routes.
app.use((req, res, next) => {
  const rawCookies = req.headers.cookie ?? "";
  let sid: string | null = null;
  for (const part of rawCookies.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === "cu_sid") sid = v.join("=");
  }
  if (!sid) {
    sid = randomBytes(12).toString("hex");
    res.setHeader("set-cookie", `cu_sid=${sid}; Path=/; Max-Age=31536000; SameSite=Lax`);
  }
  (req as any).analyticsSessionId = sid;
  if (req.method === "GET" && !req.path.startsWith("/api") && !/\.(js|css|png|svg|ico|map)$/.test(req.path)) {
    store.trackEvent({ sessionId: sid, kind: "pageview", path: req.path, source: connectSource(req) });
  }
  next();
});

app.use(express.static(path.join(__dirname, "..", "..", "public")));
app.use((req, _res, next) => {
  // cookie parsing without an extra dep
  const raw = req.headers.cookie ?? "";
  (req as any).sessionAccountId = undefined;
  for (const part of raw.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === "cu_session") (req as any).sessionAccountId = verify(v.join("="));
  }
  next();
});

// ---- OAuth (Claude platform code flow) ----
// /auth/connect opens Claude's authorize page in a new tab and shows a form
// where the user pastes the authorization code displayed on
// platform.claude.com/oauth/code/callback. That code is POSTed back to
// /auth/callback and exchanged for tokens.
app.get("/auth/connect", (req, res) => {
  const now = Date.now();
  for (const [k, v] of pendingFlows) if (now - v.createdAt > FLOW_TTL_MS) pendingFlows.delete(k);
  const state = randomBytes(16).toString("hex");
  const pkce = generatePkce();
  const source = connectSource(req);
  pendingFlows.set(state, { code_verifier: pkce.code_verifier, redirect_uri: REDIRECT_URI, createdAt: now, source, workspaceId: String(req.query.ws ?? "") || null });
  store.trackEvent({ sessionId: (req as any).analyticsSessionId, kind: "connect_click", path: "/auth/connect", source });
  const authorizeUrl = buildAuthorizeUrl({ code_challenge: pkce.code_challenge, state, redirect_uri: REDIRECT_URI });
  // JSON mode: the dashboard fetches this, opens the authorize URL in a NEW
  // tab itself, and shows the paste-code form inline. HTML mode is the
  // full-page fallback.
  if (req.query.format === "json") {
    return res.json({ authorize_url: authorizeUrl, state });
  }
  res.setHeader("content-type", "text/html");
  res.send(
    `<html><head><title>Connect Claude — 30 seconds</title>
     <meta name="viewport" content="width=device-width, initial-scale=1">
     <style>body{font-family:system-ui;max-width:52ch;margin:3rem auto;padding:0 1rem;line-height:1.5}
     input,button{font:inherit;padding:.6rem}button{cursor:pointer}.step{margin:.8rem 0}.muted{color:#888;font-size:.9em}</style></head>` +
      `<body>
      <h1>Connect Claude</h1>
      <div class="step"><strong>1.</strong> A new tab just opened on <strong>claude.com</strong> (Anthropic's own page — we never see your password). Click <strong>Authorize</strong>.</div>
      <div class="step"><strong>2.</strong> That tab shows an <strong>authorization code</strong> (a long string). Copy it.</div>
      <div class="step"><strong>3.</strong> Paste it below and hit Connect — done.</div>
      <script>window.open(${JSON.stringify(authorizeUrl)}, "_blank", "noopener");</script>
      <noscript><p><a href="${authorizeUrl}">Open the authorization page</a> (opens in this tab; come back here afterwards).</p></noscript>
      <p class="muted">Didn't open? <a href="${authorizeUrl}" target="_blank" rel="noopener">Open it again</a>.</p>
      <form method="POST" action="/auth/callback">
      <input type="hidden" name="state" value="${state}">
      <input type="text" name="code" placeholder="paste the authorization code here"
        style="width:100%;padding:0.5rem" autofocus autocomplete="off">
      <p><button type="submit">Connect</button></p>
      </form>
      <p class="muted">Tip: pasting the whole code works, including anything after a #.
      Already connected before? <a href="/login">Log in with your key</a> instead of reconnecting.</p>
      </body></html>`
  );
});

app.post("/auth/callback", async (req, res) => {
  // The code is displayed (not redirected) to the user on
  // platform.claude.com/oauth/code/callback; anything after a "#" is a
  // fragment suffix, not part of the code.
  const code = String(req.body?.code ?? req.query.code ?? "").split("#")[0].trim();
  const state = String(req.body?.state ?? req.query.state ?? "");
  const flow = pendingFlows.get(state);
  if (!code || !flow) {
    return res.status(400).send("Missing code or unknown state — restart from /auth/connect.");
  }
  pendingFlows.delete(state);
  try {
    const tokens = await exchangeCode({
      code,
      code_verifier: flow.code_verifier,
      state,
      redirect_uri: flow.redirect_uri,
    });
    // Best-effort identity FIRST: email + org uuid let us dedupe reconnects and
    // group seats by company. Never blocks or breaks the connect flow on failure.
    let profile = null;
    try {
      profile = await fetchProfile({ access_token: tokens.access_token });
    } catch { /* identity is cosmetic */ }
    const email = profile?.email ?? profile?.displayName ?? null;
    const orgUuid = profile?.organizationUuid ?? null;

    // Reconnect of an existing seat (same org or email) rotates tokens on the
    // EXISTING row — no duplicate accounts, history/share links/fleet mapping
    // all survive. This was the 9-rows-for-6-people problem in production.
    const existing = store.findByIdentity(email, orgUuid);
    const account = existing ?? store.createAccount(tokens, email, orgUuid, flow.source ?? null);
    if (existing) {
      store.reconnect(existing.id, tokens, flow.source ?? null);
      store.updateIdentity(existing.id, email, orgUuid, profile?.organizationName ?? null);
    } else if (profile) {
      store.updateIdentity(account.id, email, orgUuid, profile.organizationName);
    }
    if (flow.workspaceId && store.getWorkspace(flow.workspaceId)) {
      store.setAccountWorkspace(account.id, flow.workspaceId);
    }
    res.setHeader("set-cookie", `cu_session=${sign(account.id)}; HttpOnly; Path=/; Max-Age=2592000; SameSite=Lax`);
    store.trackEvent({ sessionId: (req as any).analyticsSessionId, kind: "oauth_complete", path: "/auth/callback", source: flow.source ?? null, accountId: account.id });
    if (req.query.format === "json") {
      // Dashboard inline flow: the page is already showing the paste form.
      return res.json({ ok: true, api_key: account.api_key, connected: true });
    }
    // Activation page: the key + the one command that makes Limitly a habit
    // (the statusline), not just a website you forget to revisit.
    res.setHeader("content-type", "text/html");
    res.send(
      `<html><head><title>Connected!</title>
       <meta name="viewport" content="width=device-width, initial-scale=1">
       <style>body{font-family:system-ui;max-width:60ch;margin:3rem auto;padding:0 1rem;line-height:1.5}
       pre{background:#0001;padding:.8rem;border-radius:8px;overflow-x:auto;font-size:.9em}
       .muted{color:#888;font-size:.9em}</style></head>
       <body>
       <h1>You're connected 🎉</h1>
       <p><a href="/">Open your dashboard</a></p>
       <h2>Make it permanent: the statusline</h2>
       <p>See your 5-hour window and weekly % right inside Claude Code, always. Run this once:</p>
       <pre>npx claude-usage statusline</pre>
       <p>Your personal key (save it — also your <a href="/login">login</a> for next time):</p>
       <pre>${account.api_key}</pre>
       <p>For the server mode, set these two and the statusline just works:</p>
       <pre>export CLAUDE_USAGE_SERVER=${BASE_URL}
export CLAUDE_USAGE_KEY=${account.api_key}</pre>
       <p class="muted">Bonus: on your dashboard, set "Start my window at…" so your 5-hour clock
       resets at the start of YOUR workday, and watch for the amber "use it or lose it" warning.</p>
       </body></html>`
    );
  } catch (err) {
    res.status(502).send(`Token exchange failed: ${String(err)}`);
  }
});

// Legacy GET callback kept for any old links: show the paste-code form again.
app.get("/auth/callback", (_req, res) => res.redirect(302, "/auth/connect"));

app.get("/auth/logout", (req, res) => {
  res.setHeader("set-cookie", "cu_session=; Path=/; Max-Age=0");
  res.redirect("/");
});

// ---- API (session or `?key=<api_key>` for the CLI) ----
function currentAccount(req: express.Request) {
  const key = String(req.query.key ?? req.headers["x-api-key"] ?? "");
  if (key) return store.getAccountByKey(key);
  const id = (req as any).sessionAccountId as string | undefined;
  return id ? store.getAccount(id) : null;
}

app.get("/api/me", (req, res) => {
  const account = currentAccount(req);
  if (!account) return res.status(401).json({ error: "not connected" });
  const snapshot = store.latestSnapshot(account.id);
  const health = getAccountHealth(account.id);
  res.json({
    connected: true,
    display_name: account.display_name,
    api_key: account.api_key,
    window_schedule_hour: account.window_schedule_hour,
    snapshot,
    health,
    notifications: store.notificationsSince(account.id, new Date(Date.now() - 7 * 86400_000).toISOString()),
  });
});

// ---- multi-account: list connected accounts + switch the browser session ----
app.get("/api/accounts", (req, res) => {
  if (!teamAuthed(req)) return res.status(401).json({ error: "admin key required" });
  const id = (req as any).sessionAccountId as string | undefined;
  res.json({
    accounts: store.listAccounts().map((a) => ({
      id: a.id,
      display_name: a.display_name,
      connected_at: a.created_at,
      current: a.id === id,
    })),
  });
});

app.post("/api/switch", (req, res) => {
  if (!teamAuthed(req)) return res.status(401).json({ error: "admin key required" });
  const id = String(req.body?.account_id ?? req.query.account_id ?? "");
  const account = store.getAccount(id);
  if (!account) return res.status(404).json({ error: "unknown account" });
  res.setHeader(
    "set-cookie",
    `cu_session=${sign(account.id)}; HttpOnly; Path=/; Max-Age=2592000; SameSite=Lax`
  );
  res.json({ ok: true, account_id: account.id });
});

app.post("/api/window-schedule", (req, res) => {
  const account = currentAccount(req);
  if (!account) return res.status(401).json({ error: "not connected" });
  const hour = req.body?.hour;
  if (hour !== null && (typeof hour !== "number" || hour < 0 || hour > 23 || !Number.isInteger(hour))) {
    return res.status(400).json({ error: "hour must be an integer 0-23 or null" });
  }
  store.setWindowSchedule(account.id, hour);
  res.json({ ok: true, window_schedule_hour: hour });
});

app.post("/api/poll", async (req, res) => {
  const account = currentAccount(req);
  if (!account) return res.status(401).json({ error: "not connected" });
  const snapshot = await pollAccount(store, account.id);
  res.json({ ok: true, snapshot });
});

// One-line output for `npx claude-usage statusline` (plain text).
app.get("/api/statusline", async (req, res) => {
  const account = currentAccount(req);
  if (!account) return res.status(401).send("not connected");
  store.trackEvent({ sessionId: (req as any).analyticsSessionId, kind: "statusline", path: "/api/statusline", accountId: account.id });
  const snapshot = store.latestSnapshot(account.id);
  if (!snapshot) return res.send("5h –");
  res.setHeader("content-type", "text/plain; charset=utf-8");
  res.send(statusline(snapshot) + "\n");
});

app.get("/api/health", (_req, res) => res.json({ ok: true }));

// ---- rescue endpoint: POST an Anthropic Messages body; on 429/overloaded we
// log the refusal, retry, and downshift models until it succeeds. Auth = the
// seat's personal key (same as the CLI). Response headers tell the story:
// x-limitly-attempts, x-limitly-rescued, x-limitly-model.
app.post("/v1/rescue", async (req, res) => {
  const account = currentAccount(req);
  if (!account) return res.status(401).json({ error: "not connected — pass ?key= or x-api-key" });
  const body = req.body;
  if (!body || !Array.isArray(body.messages)) return res.status(400).json({ error: "Anthropic Messages body required (model, messages, max_tokens)" });
  // Plan gate: an expired team trial pauses rescue until the workspace is active.
  if (account.workspace_id) {
    const ws = store.getWorkspace(account.workspace_id);
    if (ws && ws.plan !== "active" && Date.parse(ws.trial_ends_at) < Date.now()) {
      return res.status(402).json({ error: "Team trial ended — add payment to keep rescuing ($4/seat/mo)", workspace: ws.name });
    }
  }
  try {
    const accessToken = await store.getValidAccessToken(account);
    const result = await rescueMessages({ access_token: accessToken, body });
    store.logRescue({
      accountId: account.id,
      modelRequested: String(body.model ?? "claude-sonnet-4-6"),
      modelServed: result.modelServed,
      attempts: result.attempts.length,
      rescued: result.rescued,
      ok: result.ok,
    });
    res.setHeader("x-limitly-attempts", String(result.attempts.length));
    res.setHeader("x-limitly-rescued", result.rescued ? "1" : "0");
    res.setHeader("x-limitly-model", result.modelServed);
    res.status(result.status || 200).json(result.body);
  } catch (err) {
    res.status(502).json({ error: String(err instanceof Error ? err.message : err) });
  }
});

// ---- analytics dashboard (admin) ----
app.get("/api/analytics", (req, res) => {
  if (!teamAuthed(req)) return res.status(401).json({ error: "admin key required" });
  const days = Math.min(90, Math.max(1, Number(req.query.days ?? 30)));
  res.json(store.analyticsSummary(days));
});

// ---- prod-compatible admin endpoints (x-analytics-token accepted) ----
app.get("/api/admin/accounts", (req, res) => {
  if (!teamAuthed(req)) return res.status(401).json({ error: "analytics access denied" });
  res.json({
    accounts: store.listAccounts().map((a) => ({
      id: a.id,
      displayName: a.display_name,
      createdAt: a.created_at,
      tokenExpiresAt: a.access_token_expires_at,
      identity: a.display_name ? { email_address: a.display_name, memberships: a.org_name ? [{ organization: { name: a.org_name } }] : [] } : null,
      plan: {},
      resets: null,
      latestUsage: store.latestSnapshot(a.id),
      source: a.source,
    })),
  });
});
app.get("/api/admin/users", (req, res) => {
  if (!teamAuthed(req)) return res.status(401).json({ error: "analytics access denied" });
  res.json({
    users: store.listAccounts().map((a) => ({
      id: a.id, email: a.display_name, createdAt: a.created_at,
      lastSeen: store.latestSnapshot(a.id)?.fetchedAt ?? a.created_at, connected: true,
    })),
  });
});
// Full-fidelity backup (includes tokens) — use before every redeploy.
app.get("/api/admin/export", (req, res) => {
  if (!teamAuthed(req)) return res.status(401).json({ error: "analytics access denied" });
  res.json({ exported_at: new Date().toISOString(), accounts: store.listAccounts() });
});
// Restore from that backup: preserves ids, personal keys, tokens, share links.
app.post("/api/admin/import", (req, res) => {
  if (!teamAuthed(req)) return res.status(401).json({ error: "analytics access denied" });
  const accounts = req.body?.accounts;
  if (!Array.isArray(accounts)) return res.status(400).json({ error: "accounts array required" });
  store.importAccounts(accounts);
  res.json({ ok: true, count: accounts.length });
});

// ---- team / company dashboard ----
// One JSON payload for the whole company: every seat with its latest usage,
// health, per-model task categorization, and rule-based management advice.
// /team (public/team.html) renders it, grouped by org_id.
app.get("/api/team", (req, res) => {
  if (!teamAuthed(req)) return res.status(401).json({ error: "admin key required" });
  const ws = workspaceFor(req);
  const accounts = ws ? store.listAccounts().filter((a) => a.workspace_id === ws.id) : store.listAccounts();
  const seats = accounts.map((a) => {
    const snapshot = store.latestSnapshot(a.id);
    const health = getAccountHealth(a.id);
    return {
      id: a.id,
      display_name: a.display_name,
      org_id: a.org_id,
      org_name: a.org_name,
      source: a.source,
      share_token: a.share_token,
      connected_at: a.created_at,
      window_schedule_hour: a.window_schedule_hour,
      health,
      advice: seatAdvice({ snapshot, lastErrorKind: health.lastError?.kind ?? null }),
      snapshot: snapshot
        ? {
            fetchedAt: snapshot.fetchedAt,
            fiveHour: snapshot.fiveHour
              ? {
                  used: snapshot.fiveHour.used,
                  limit: snapshot.fiveHour.limit,
                  pct: snapshot.fiveHour.pct,
                  resetsAt: snapshot.fiveHour.resetsAt,
                  minutesToReset: snapshot.fiveHour.minutesToReset,
                  perModel: snapshot.fiveHour.perModel.map((m) => ({ ...m, category: modelCategory(m.model) })),
                }
              : null,
            weekly: snapshot.weekly,
            burnRateEta: snapshot.burnRateEta,
            useItOrLoseIt: snapshot.useItOrLoseIt,
            recentWindows: snapshot.recentWindows.slice(0, 12).map((w) => ({
              startedAt: w.startedAt,
              pct: w.pct,
              used: w.used,
              limit: w.limit,
            })),
          }
        : null,
    };
  });
  res.json({ seats, generated_at: new Date().toISOString(), workspace: ws ? { id: ws.id, name: ws.name, plan: ws.plan, trial_ends_at: ws.trial_ends_at } : null });
});

// ---- enterprise: workspaces, trials, pricing ----
// Self-serve team signup: no card, 14-day trial, then $4/seat/mo.
app.post("/teams/signup", (req, res) => {
  const name = String(req.body?.name ?? "").trim().slice(0, 100);
  const email = String(req.body?.admin_email ?? "").trim().slice(0, 200) || null;
  if (!name) return res.status(400).json({ error: "workspace name required" });
  const ws = store.createWorkspace(name, email);
  res.json({
    ok: true,
    workspace_id: ws.id,
    admin_key: ws.admin_key,
    invite_url: `${BASE_URL}/join/${ws.id}`,
    admin_url: `${BASE_URL}/team?key=${ws.admin_key}`,
    trial_ends_at: ws.trial_ends_at,
    price_per_seat_month: 4,
  });
});
app.get("/join/:id", (req, res) => {
  const ws = store.getWorkspace(String(req.params.id));
  if (!ws) return res.status(404).send("Unknown invite link");
  // Carry the workspace through the normal connect flow: /auth/connect?ws=<id>
  res.redirect(302, `/auth/connect?ws=${encodeURIComponent(ws.id)}`);
});
app.get("/pricing", (_req, res) => res.sendFile(path.join(__dirname, "..", "..", "public", "pricing.html")));
app.get("/api/team/billing", (req, res) => {
  const ws = workspaceFor(req);
  if (!ws) return res.status(400).json({ error: "workspace admin key required" });
  const seats = store.listAccounts().filter((a) => a.workspace_id === ws.id).length;
  res.json({
    workspace: ws,
    seats,
    price_per_seat_month: 4,
    monthly_total: seats * 4,
    trial_days_left: Math.max(0, Math.ceil((Date.parse(ws.trial_ends_at) - Date.now()) / 86400_000)),
    payment_link: process.env.STRIPE_TEAM_PAYMENT_LINK ?? null,
  });
});

app.get("/terms", (_req, res) =>
  res.send(
    `<html><body style="font-family:system-ui;max-width:60ch;margin:2rem auto">
      <h1>Terms of Service</h1>
      <p>Free service. You connect your own Anthropic/Claude account via OAuth; we fetch <em>your</em> usage data on your behalf.</p>
      <p>We store your access and refresh tokens to poll your usage. You can disconnect at any time by emailing us, which deletes your tokens and data.</p>
      <p>No warranty. Not affiliated with Anthropic.</p>
      <p><a href="/">← back</a></p></body></html>`
  )
);
app.get("/privacy", (_req, res) =>
  res.send(
    `<html><body style="font-family:system-ui;max-width:60ch;margin:2rem auto">
      <h1>Privacy Policy</h1>
      <p><strong>What we store:</strong> your OAuth access token, refresh token, account id, and the usage snapshots we fetch for you.</p>
      <p><strong>Why:</strong> we store your access token to fetch your usage data (every few minutes) so your dashboard stays current. Refresh tokens are required to keep access without re-login.</p>
      <p><strong>Retention:</strong> kept until you disconnect. Deleting your account removes all tokens and snapshots.</p>
      <p><strong>What we don't do:</strong> we don't read your conversations, don't send messages on your behalf (except the single 1-token window-start ping you explicitly schedule), and never sell data.</p>
      <p><a href="/">← back</a></p></body></html>`
  )
);


app.get("/team", (_req, res) => res.sendFile(path.join(__dirname, "..", "..", "public", "team.html")));

// ---- seat login + read-only share links ----
// A seat's personal login = the CLI/api key shown at connect time. This gives
// each team member a real login to their own dashboard without any admin key.
app.post("/api/seat-login", (req, res) => {
  const key = String(req.body?.api_key ?? "").trim();
  const account = key ? store.getAccountByKey(key) : null;
  if (!account) return res.status(401).json({ error: "unknown key — use the key shown when you connected" });
  store.trackEvent({ sessionId: (req as any).analyticsSessionId, kind: "seat_login", path: "/api/seat-login", accountId: account.id });
  res.setHeader("set-cookie", `cu_session=${sign(account.id)}; HttpOnly; Path=/; Max-Age=2592000; SameSite=Lax`);
  res.json({ ok: true, account_id: account.id });
});
app.get("/login", (_req, res) => res.sendFile(path.join(__dirname, "..", "..", "public", "login.html")));

// Admin mints (once) a read-only public link per seat; recipients need no login.
app.post("/api/seats/:id/share", (req, res) => {
  if (!teamAuthed(req)) return res.status(401).json({ error: "admin key required" });
  const token = store.ensureShareToken(String(req.params.id));
  if (!token) return res.status(404).json({ error: "unknown seat" });
  res.json({ ok: true, share_url: `${BASE_URL}/share/${token}` });
});
app.get("/share/:token", (_req, res) => res.sendFile(path.join(__dirname, "..", "..", "public", "share.html")));
app.get("/api/share/:token", (req, res) => {
  const account = store.getAccountByShareToken(String(req.params.token));
  if (!account) return res.status(404).json({ error: "unknown share link" });
  const snapshot = store.latestSnapshot(account.id);
  // Read-only subset: no tokens, no api_key, no health internals beyond last poll.
  res.json({
    display_name: account.display_name,
    org_name: account.org_name,
    snapshot,
    health: { lastSuccessAt: getAccountHealth(account.id).lastSuccessAt },
  });
});

app.get("*", (_req, res) => res.sendFile(path.join(__dirname, "..", "..", "public", "index.html")));

// ---- poll one account now (shared with the scheduler) ----

/** Per-account health surfaced to the dashboard (in-memory; not sensitive). */
export interface AccountHealth {
  lastError: { kind: string; message: string; at: string } | null;
  lastSuccessAt: string | null;
}
const accountHealth = new Map<string, AccountHealth>();
export function getAccountHealth(accountId: string): AccountHealth {
  return accountHealth.get(accountId) ?? { lastError: null, lastSuccessAt: null };
}

export async function pollAccount(store: Store, accountId: string) {
  const account = store.getAccount(accountId);
  if (!account) return null;
  const health = getAccountHealth(accountId);
  try {
    const accessToken = await store.getValidAccessToken(account);
    let raw: RawUsage;
    try {
      raw = await fetchUsage({ access_token: accessToken });
    } catch (err) {
      // Auth rejected on a token we thought was fresh: force one refresh-token
      // rotation and retry once. If the refresh also fails, the error
      // propagates as a clear auth error state.
      if (err instanceof UsageFetchError && err.kind === "auth") {
        const fresh = await store.forceRefreshToken(store.getAccount(accountId)!);
        raw = await fetchUsage({ access_token: fresh });
      } else {
        throw err;
      }
    }
    const prev = store.latestSnapshot(accountId);
    const snapshot = store.saveRaw(accountId, raw);
    if (prev && detectReset(prev, snapshot)) {
      store.addNotification(accountId, "quota_reset", "Your 5-hour quota just reset 🎉");
    }
    accountHealth.set(accountId, { lastError: null, lastSuccessAt: snapshot.fetchedAt });
    return snapshot;
  } catch (err) {
    const kind = err instanceof UsageFetchError ? err.kind
      : /refresh/i.test(String(err)) ? "auth"
      : "unknown";
    health.lastError = { kind, message: String(err instanceof Error ? err.message : err), at: new Date().toISOString() };
    accountHealth.set(accountId, health);
    throw err;
  }
}
export { store, app };

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`claude-usage web listening on ${BASE_URL} (db: ${DATABASE_PATH})`);
    startSchedulers(store, pollAccount);
    // Optional fleet bridge in the same process tree (prod: FLEET_URL set).
    // Imports new seats into the fleet and keeps tokens in sync, no cron needed.
    if (process.env.FLEET_URL && process.env.FLEET_ADMIN_PASSWORD) {
      const bridgePath = path.join(__dirname, "..", "..", "..", "..", "scripts", "fleet-bridge.mjs");
      const child = spawn(process.execPath, [bridgePath, "--loop"], {
        env: {
          ...process.env,
          FLEET_BASE_URL: process.env.FLEET_URL,
          LIMITLY_DB: DATABASE_PATH,
        },
        stdio: "inherit",
      });
      child.on("error", (e) => console.error("[fleet-bridge] failed to start:", e));
      console.log(`[fleet-bridge] running against ${process.env.FLEET_URL}`);
    }
  });
}
