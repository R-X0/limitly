/**
 * Express server: OAuth flow, dashboard API, statusline endpoint, and the
 * two schedulers (usage polling every POLL_MINUTES, window-start pings every
 * minute).
 *
 * Env:
 *   PORT                 (default 3000)
 *   DATABASE_URL        PostgreSQL connection string, e.g. postgres://user:pass@host:5432/db
 *   DATABASE_PATH        (dev only) where the fallback token-encryption key file lives
 *   TOKEN_ENCRYPTION_KEY 32-byte key (base64/hex) for tokens at rest; required when NODE_ENV=production
 *   BASE_URL            public origin, e.g. https://usage.example.com
 *   OAUTH_REDIRECT_URI   override (default Claude's official
 *                       https://platform.claude.com/oauth/code/callback — the
 *                       platform code flow: the user pastes the code shown on
 *                       that page back into this app)
 *   POLL_MINUTES        usage poll interval per account (default 10)
 *   DISABLE_SCHEDULERS  "1" = serve the app without polling/autopilot (demos, tests)
 *   ANALYTICS_TOKEN     secret that unlocks /analytics and /api/analytics (header x-analytics-token)
 *   ANALYTICS_ADMIN_IDS comma-separated account ids whose browser session may view analytics
 *   ANALYTICS_RETENTION_DAYS page-view retention (default 90)
 *   SESSION_SECRET      signs the per-browser Claude-account cookies
 *
 * Sign-in is optional. Two ways into the dashboard:
 *   - Guest (one click): the OAuth callback sets the signed `cu_session`
 *     cookie for the new Claude account. While that account has no owner
 *     (accounts.user_email IS NULL) the cookie alone opens the dashboard.
 *   - Saved account: email + password (/api/auth/*). The login is a random
 *     token in the HttpOnly `lm_user` cookie, stored hashed in user_sessions
 *     (30 days). Signing up or logging in claims this browser's guest accounts.
 * The dashboard pages and API need one of the two. Once an account is owned by
 * a user, only that user's login opens it. The public landing page, OAuth
 * connect flow, CLI/statusline, local-agent ingest and owner-token endpoints
 * need neither.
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
  statusline,
  startWindow,
  UsageFetchError,
  evaluateAlerts,
  mergeSettings,
  SettingsValidationError,
  planWindows,
  upcomingSlots,
  buildHistory,
  windowsToCsv,
  LOOKBACK_OPTIONS,
  fmtMinuteOfDay,
  headroomPercent,
  rawFromRateLimits,
  RateLimitsValidationError,
  hashPassword,
  verifyPassword,
  normalizeEmail,
  MIN_PASSWORD_LENGTH,
  MAX_PASSWORD_LENGTH,
  USER_SESSION_TTL_MS,
  fetchProfile,
  seatAdvice,
  modelCategory,
  rescueMessages,
} from "@claude-usage/core";
import { forecastQuota } from "@claude-usage/core";
import { provisionAccount, listProvisioned } from "@claude-usage/core";
import type { Account, RawUsage, Settings, UsageSnapshot } from "@claude-usage/core";
import { startSchedulers } from "./scheduler.js";
import { deliverAlerts, postWebhook } from "./notify.js";
import { ANALYTICS_PAGE } from "./analyticsPage.js";
import { runDrainAnalysis } from "./drain.js";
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
const pendingFlows = new Map<
  string,
  { code_verifier: string; redirect_uri: string; createdAt: number; source: string | null; workspaceId: string | null }
>();
const FLOW_TTL_MS = 15 * 60_000;
const MAX_PENDING_FLOWS = 2000;

/** Attribution for the connect flow: explicit ?utm_source= wins, else referrer host. */
function connectSource(req: express.Request): string | null {
  const utm = String(req.query.utm_source ?? "").trim();
  if (utm) return utm.slice(0, 100);
  const ref = String(req.headers.referer ?? "");
  try {
    return ref ? new URL(ref).host.slice(0, 100) : null;
  } catch {
    return null;
  }
}

// Team dashboard admin key: when set, the team endpoints require it (?key= or
// x-admin-key header). ANALYTICS_TOKEN (prod compatibility, incl. x-analytics-token)
// is also accepted, as are per-workspace "wk_" admin keys. Store calls are async
// now, so this must be awaited (an un-awaited Promise is always truthy).
const TEAM_ADMIN_KEY = process.env.TEAM_ADMIN_KEY ?? "";
function teamAuthKey(req: express.Request): string {
  return String(req.query.key ?? req.headers["x-admin-key"] ?? req.headers["x-analytics-token"] ?? "");
}
async function teamAuthed(req: express.Request): Promise<boolean> {
  const key = teamAuthKey(req);
  if (TEAM_ADMIN_KEY && key === TEAM_ADMIN_KEY) return true;
  if (ANALYTICS_TOKEN && key === ANALYTICS_TOKEN) return true;
  if (key && (await store.getWorkspaceByKey(key))) return true; // workspace admin key
  return !TEAM_ADMIN_KEY && !ANALYTICS_TOKEN; // open only when nothing is configured
}
/** Workspace whose admin key is on this request (null = superadmin/personal). */
async function workspaceFor(req: express.Request) {
  const key = teamAuthKey(req);
  return key ? store.getWorkspaceByKey(key) : null;
}
/** Strict admin gate for full-fidelity backup/restore: TEAM_ADMIN_KEY or ANALYTICS_TOKEN only (never a workspace key). */
function adminAuthed(req: express.Request): boolean {
  const key = teamAuthKey(req);
  return (TEAM_ADMIN_KEY && key === TEAM_ADMIN_KEY) || (!!ANALYTICS_TOKEN && key === ANALYTICS_TOKEN);
}
/** The OAuth `state` is also set as a cookie so a callback only completes in the browser that started it. */
const OAUTH_COOKIE = "cu_oauth";
function prunePendingFlows(now = Date.now()) {
  for (const [k, f] of pendingFlows) if (now - f.createdAt > FLOW_TTL_MS) pendingFlows.delete(k);
  while (pendingFlows.size >= MAX_PENDING_FLOWS) pendingFlows.delete(pendingFlows.keys().next().value as string);
}

// Trivial signed-cookie session: cookie value "<accountId>.<hmac>".
import { createHmac, timingSafeEqual } from "node:crypto";
if (!process.env.SESSION_SECRET && process.env.NODE_ENV === "production") {
  console.error(
    "[security] SESSION_SECRET is not set: sessions use a random per-process secret, so every deploy logs everyone out. Set SESSION_SECRET."
  );
}
const SESSION_SECRET = process.env.SESSION_SECRET ?? randomBytes(32).toString("hex");

/** Constant-time compare that never throws (length or multi-byte mismatches just return false). */
function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

function sign(accountId: string): string {
  return `${accountId}.${createHmac("sha256", SESSION_SECRET).update(accountId).digest("hex")}`;
}
function verify(cookie: string | undefined): string | null {
  if (!cookie) return null;
  const idx = cookie.lastIndexOf(".");
  if (idx < 0) return null;
  const id = cookie.slice(0, idx);
  return safeEqual(sign(id), cookie) ? id : null;
}

/**
 * Accounts this browser has connected, as a signed cookie "id1,id2.<hmac>".
 * Multi-account listing and switching are limited to these ids, so knowing an
 * account id is never enough to open it.
 */
const ACCOUNTS_COOKIE = "cu_accounts";
/** Anonymous per-browser-session id used only to count unique sessions in site analytics. */
const ANALYTICS_COOKIE = "cu_sid";
function signList(ids: string[]): string {
  const v = ids.join(",");
  return `${v}.${createHmac("sha256", SESSION_SECRET).update(`list:${v}`).digest("hex")}`;
}
function verifyList(cookie: string | undefined): string[] {
  if (!cookie) return [];
  const idx = cookie.lastIndexOf(".");
  if (idx < 0) return [];
  const v = cookie.slice(0, idx);
  if (!safeEqual(signList(v ? v.split(",") : []), cookie)) return [];
  return v ? v.split(",").filter(Boolean) : [];
}
const SECURE = BASE_URL.startsWith("https://") ? "; Secure" : "";
const COOKIE_ATTRS = `HttpOnly; Path=/; Max-Age=2592000; SameSite=Lax${SECURE}`;
/** Login cookie: Secure on https deployments and always in production. */
const USER_COOKIE = "lm_user";
const USER_SECURE = SECURE || process.env.NODE_ENV === "production" ? "; Secure" : "";
const USER_COOKIE_ATTRS = `HttpOnly; Path=/; Max-Age=${Math.floor(USER_SESSION_TTL_MS / 1000)}; SameSite=Lax${USER_SECURE}`;
const CLEAR_ACCOUNT_COOKIES = ["cu_session=; Path=/; Max-Age=0", `${ACCOUNTS_COOKIE}=; Path=/; Max-Age=0`];
function sessionCookies(accountId: string, knownIds: string[]): string[] {
  const ids = [...new Set([...knownIds, accountId])].slice(-10);
  return [`cu_session=${sign(accountId)}; ${COOKIE_ATTRS}`, `${ACCOUNTS_COOKIE}=${signList(ids)}; ${COOKIE_ATTRS}`];
}

const app = express();
app.use(express.json({ limit: "4mb" }));
app.use(express.urlencoded({ extended: false, limit: "16kb" })); // the no-JS /auth/connect form posts urlencoded

// CSRF defense in depth: a state-changing request that carries an Origin must
// come from this site. (Clients without an Origin, like curl or the CLI, pass.)
app.use((req, res, next) => {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
  const origin = req.headers.origin;
  if (!origin) return next();
  let host: string | null = null;
  try {
    host = new URL(origin).host;
  } catch {
    /* malformed Origin */
  }
  const allowed = host !== null && (host === req.headers.host || host === new URL(BASE_URL).host);
  if (!allowed) return res.status(403).json({ error: "cross-site request blocked" });
  next();
});
app.use((req, _res, next) => {
  // cookie parsing without an extra dep
  const raw = req.headers.cookie ?? "";
  (req as any).sessionAccountId = undefined;
  (req as any).knownAccountIds = [] as string[];
  for (const part of raw.split(";")) {
    const [k, ...v] = part.trim().split("=");
    const value = v.join("=");
    if (k === "cu_session") (req as any).sessionAccountId = verify(value);
    if (k === OAUTH_COOKIE) (req as any).oauthState = value;
    if (k === USER_COOKIE && /^[A-Za-z0-9_-]{20,100}$/.test(value)) (req as any).userToken = value;
    if (k === ANALYTICS_COOKIE && /^[a-f0-9]{32}$/.test(value)) (req as any).analyticsSessionId = value;
    if (k === ACCOUNTS_COOKIE) {
      let decoded = value;
      try {
        decoded = decodeURIComponent(value);
      } catch {
        decoded = ""; // malformed cookie: treat as absent rather than failing the request
      }
      (req as any).knownAccountIds = verifyList(decoded);
    }
  }
  next();
});

// ---- page-view analytics ----
// Logs one row per HTML page load (not API calls, assets or the auth flow):
// timestamp, path, referrer, user agent, an anonymous per-browser-session id
// and the signed-in account if any. No IP addresses are stored.
const ANALYTICS_RETENTION_DAYS = Math.max(1, Number(process.env.ANALYTICS_RETENTION_DAYS ?? 90) || 90);
let lastAnalyticsPrune = 0;

export function isPageView(req: express.Request): boolean {
  if (req.method !== "GET") return false;
  const p = req.path;
  if (p.startsWith("/api/") || p.startsWith("/auth/") || p === "/analytics") return false;
  if (path.extname(p) !== "") return false; // static assets (og.png, app.js, favicon...)
  return String(req.headers.accept ?? "").includes("text/html");
}

app.use(async (req, res, next) => {
  if (!isPageView(req)) return next();
  try {
    let sid = (req as any).analyticsSessionId as string | undefined;
    if (!sid) {
      sid = randomBytes(16).toString("hex");
      // Session cookie (no Max-Age): a "session" ends when the browser closes.
      res.append("set-cookie", `${ANALYTICS_COOKIE}=${sid}; HttpOnly; Path=/; SameSite=Lax${SECURE}`);
    }
    const accountId = ((req as any).sessionAccountId as string | null | undefined) ?? null;
    const utm = typeof req.query.utm_source === "string" ? req.query.utm_source : null;
    await store.recordAnalyticsEvent({
      path: req.path,
      referrer: req.headers.referer ?? null,
      userAgent: req.headers["user-agent"] ?? null,
      sessionId: sid ?? null,
      accountId: accountId && (await store.getAccount(accountId)) ? accountId : null,
      utmSource: utm,
    });
    const now = Date.now();
    if (now - lastAnalyticsPrune > 3_600_000) {
      lastAnalyticsPrune = now;
      await store.pruneAnalytics(new Date(now - ANALYTICS_RETENTION_DAYS * 86_400_000).toISOString());
    }
  } catch (err) {
    console.error("[analytics] failed to record page view:", String(err)); // never break the page
  }
  next();
});

app.use(express.static(path.join(__dirname, "..", "..", "public")));

// ---- sign-in (email + password) ----
interface SignedInUser {
  id: string;
  email: string;
}
const userOf = (req: express.Request): SignedInUser | null => (req as any).user ?? null;

app.use(async (req, _res, next) => {
  (req as any).user = null;
  const token = (req as any).userToken as string | undefined;
  if (!token) return next();
  try {
    (req as any).user = await store.getUserBySessionToken(token);
  } catch (err) {
    console.error("[auth] session lookup failed:", String(err));
  }
  next();
});

/**
 * /api endpoints that work without a signed-in user: health, the auth routes
 * themselves, funnel tracking, owner-token endpoints (they check their own
 * token), the CLI statusline, local-agent ingest and account creation, and
 * /api/me when called with the read-only CLI key.
 */
function isPublicApi(req: express.Request): boolean {
  const p = req.path;
  if (["/api/health", "/api/analytics", "/api/statusline", "/api/ingest", "/api/provisioned", "/api/local/accounts", "/api/team", "/api/team/billing", "/api/seat-login"].includes(p)) {
    return true;
  }
  if (p.startsWith("/api/auth/") || p.startsWith("/api/track/") || p.startsWith("/api/admin/")) return true;
  // v2 team endpoints: each checks its own key (teamAuthed / workspace / share token).
  if (p.startsWith("/api/seats/") || p.startsWith("/api/share/")) return true;
  if (p === "/api/me" && (req.headers["x-api-key"] || req.query.key)) return true;
  return false;
}

const APP_PAGES = ["/dashboard", "/autopilot", "/history", "/alerts", "/settings"];

/**
 * Guest session: no Limitly login, but a signed `cu_session` cookie for a
 * Claude account nobody has claimed yet (the one-click path). Resolved only
 * for API calls and dashboard pages, so assets and the landing page skip the
 * lookup.
 */
const guestOf = (req: express.Request): string | null => (req as any).guestAccountId ?? null;
app.use(async (req, _res, next) => {
  (req as any).guestAccountId = null;
  const id = (req as any).sessionAccountId as string | null | undefined;
  if (!id || userOf(req) || !(req.path.startsWith("/api/") || APP_PAGES.includes(req.path))) return next();
  try {
    const account = await store.getAccount(id);
    if (account && !account.user_email) (req as any).guestAccountId = account.id;
  } catch (err) {
    console.error("[auth] guest session lookup failed:", String(err));
  }
  next();
});

app.use((req, res, next) => {
  if (!req.path.startsWith("/api/") || isPublicApi(req) || userOf(req) || guestOf(req)) return next();
  res.status(401).json({ error: "login required", code: "auth_required" });
});

/** Dashboard pages need a login or a guest session; the sign-in pages bounce a signed-in user to the dashboard. */
app.get(APP_PAGES, (req, res, next) => (userOf(req) || guestOf(req) ? next() : res.redirect(302, "/login")));
app.get(["/login", "/signup"], (req, res, next) => (userOf(req) ? res.redirect(302, "/dashboard") : next()));

/**
 * After signup/login: claim this browser's unowned Claude accounts for the
 * user, then point the account cookies at the user's own accounts only (so a
 * shared browser never shows the previous person's accounts).
 */
async function startUserSession(req: express.Request, res: express.Response, user: SignedInUser) {
  const sessionId = (req as any).sessionAccountId as string | null | undefined;
  const browserIds = [...new Set([...(((req as any).knownAccountIds as string[]) ?? []), ...(sessionId ? [sessionId] : [])])];
  await store.claimAccountsForUser(user.email, browserIds);
  const owned = await store.listAccountIdsForUser(user.email);
  const token = await store.createUserSession(user.id);
  const current = sessionId && owned.includes(sessionId) ? sessionId : owned[owned.length - 1];
  res.setHeader("set-cookie", [
    `${USER_COOKIE}=${token}; ${USER_COOKIE_ATTRS}`,
    ...(current ? sessionCookies(current, owned.filter((id) => id !== current).slice(-9)) : CLEAR_ACCOUNT_COOKIES),
  ]);
}

function readCredentials(req: express.Request, res: express.Response): { email: string; password: string } | null {
  const email = normalizeEmail(req.body?.email);
  const password = req.body?.password;
  if (!email) {
    res.status(400).json({ error: "Enter a valid email address." });
    return null;
  }
  if (typeof password !== "string" || password.length < MIN_PASSWORD_LENGTH) {
    res.status(400).json({ error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters.` });
    return null;
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    res.status(400).json({ error: `Password must be at most ${MAX_PASSWORD_LENGTH} characters.` });
    return null;
  }
  return { email, password };
}

app.post("/api/auth/signup", async (req, res) => {
  if (rateLimited(`signup:${req.ip}`, 10, 3_600_000)) {
    return res.status(429).json({ error: "Too many sign-ups from this network. Try again later." });
  }
  const creds = readCredentials(req, res);
  if (!creds) return;
  const user = await store.createUser(creds.email, await hashPassword(creds.password));
  if (!user) return res.status(409).json({ error: "An account with this email already exists. Log in instead." });
  await startUserSession(req, res, user);
  res.status(201).json({ ok: true, user: { id: user.id, email: user.email } });
});

// A real hash to verify against when the email is unknown, so timing does not reveal which emails exist.
const DUMMY_HASH = hashPassword(randomBytes(16).toString("hex"));
app.post("/api/auth/login", async (req, res) => {
  const email = normalizeEmail(req.body?.email);
  const password = typeof req.body?.password === "string" ? req.body.password : "";
  if (rateLimited(`login:${req.ip}`, 30, 15 * 60_000) || (email && rateLimited(`login:${email}`, 10, 15 * 60_000))) {
    return res.status(429).json({ error: "Too many attempts. Wait a few minutes and try again." });
  }
  if (!email || !password || password.length > MAX_PASSWORD_LENGTH) {
    return res.status(400).json({ error: "Enter your email and password." });
  }
  const user = await store.getUserByEmail(email);
  const ok = await verifyPassword(password, user?.password_hash ?? (await DUMMY_HASH));
  if (!user || !ok) return res.status(401).json({ error: "Wrong email or password." });
  await startUserSession(req, res, user);
  res.json({ ok: true, user: { id: user.id, email: user.email } });
});

async function endUserSession(req: express.Request, res: express.Response) {
  const token = (req as any).userToken as string | undefined;
  if (token) await store.deleteUserSession(token);
  res.setHeader("set-cookie", [`${USER_COOKIE}=; Path=/; Max-Age=0`, ...CLEAR_ACCOUNT_COOKIES]);
}

app.post("/api/auth/logout", async (req, res) => {
  await endUserSession(req, res);
  res.json({ ok: true });
});

app.get("/api/auth/me", (req, res) => {
  const user = userOf(req);
  res.setHeader("cache-control", "no-store");
  // `guest`: no login, but this browser holds an unclaimed Claude account (one-click path).
  if (!user) return res.status(401).json({ error: "not logged in", guest: !!guestOf(req) });
  res.json({ user: { id: user.id, email: user.email } });
});

/**
 * An account row is usable by the signed-in user when it is theirs or not owned
 * by anyone yet. Without a login (guest), only unowned accounts are usable: a
 * saved account needs its owner's login.
 */
function ownedByUser(req: express.Request, account: Account | null): boolean {
  if (!account) return false;
  const user = userOf(req);
  if (!user) return !account.user_email;
  return !account.user_email || account.user_email === user.email;
}

// ---- OAuth (Claude platform code flow) ----
// /auth/connect opens Claude's authorize page in a new tab and shows a form
// where the user pastes the authorization code displayed on
// platform.claude.com/oauth/code/callback. That code is POSTed back to
// /auth/callback and exchanged for tokens.
app.get("/auth/connect", (req, res) => {
  const state = randomBytes(16).toString("hex");
  const pkce = generatePkce();
  prunePendingFlows();
  const source = connectSource(req);
  pendingFlows.set(state, {
    code_verifier: pkce.code_verifier,
    redirect_uri: REDIRECT_URI,
    createdAt: Date.now(),
    source,
    workspaceId: String(req.query.ws ?? "") || null,
  });
  void store.trackEvent({ sessionId: (req as any).analyticsSessionId, kind: "connect_click", path: "/auth/connect", source }).catch(() => undefined);
  res.setHeader("set-cookie", `${OAUTH_COOKIE}=${state}; HttpOnly; Path=/; Max-Age=900; SameSite=Lax${SECURE}`);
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
      Already connected before? <a href="/login/key">Log in with your key</a> instead of reconnecting.</p>
      </body></html>`
  );
});

app.post("/auth/callback", async (req, res) => {
  // The code is displayed (not redirected) to the user on
  // platform.claude.com/oauth/code/callback; anything after a "#" is a
  // fragment suffix, not part of the code.
  // Body only (never the query string), and the state must match this browser's
  // own cu_oauth cookie: otherwise a crafted link could log a victim into an
  // attacker's Claude account (login CSRF).
  const code = String(req.body?.code ?? "").split("#")[0].trim();
  const state = String(req.body?.state ?? "");
  const flow = pendingFlows.get(state);
  const sameBrowser = typeof (req as any).oauthState === "string" && safeEqual((req as any).oauthState, state);
  if (!code || !flow || !sameBrowser || Date.now() - flow.createdAt > FLOW_TTL_MS) {
    res.setHeader("content-type", "text/plain; charset=utf-8");
    return res.status(400).send("Missing code or unknown or expired state. Restart from /auth/connect in this browser.");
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
    } catch {
      /* identity is cosmetic */
    }
    const email = profile?.email ?? profile?.displayName ?? null;
    const orgUuid = profile?.organizationUuid ?? null;

    // Reconnect of an existing seat (same org or email) rotates tokens on the
    // EXISTING row — no duplicate accounts; history, share links and fleet
    // mapping all survive (the "9 rows for 6 people" problem in production).
    const existing = await store.findByIdentity(email, orgUuid);
    const account = existing ?? (await store.createAccount(tokens, email, orgUuid, flow.source ?? null));
    if (existing) {
      await store.reconnect(existing.id, tokens, flow.source ?? null);
      await store.updateIdentity(existing.id, email, orgUuid, profile?.organizationName ?? null);
    } else if (profile) {
      await store.updateIdentity(account.id, email, orgUuid, profile.organizationName);
    }
    if (flow.workspaceId && (await store.getWorkspace(flow.workspaceId))) {
      await store.setAccountWorkspace(account.id, flow.workspaceId);
    }
    const user = userOf(req);
    if (user) await store.claimAccountsForUser(user.email, [account.id]);
    provisionAccount(store, account.id);
    res.setHeader("set-cookie", sessionCookies(account.id, (req as any).knownAccountIds ?? []));
    void store.trackEvent({
      sessionId: (req as any).analyticsSessionId,
      kind: "oauth_complete",
      path: "/auth/callback",
      source: flow.source ?? null,
      accountId: account.id,
    }).catch(() => undefined);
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
       <p>Your personal key (save it — also your <a href="/login/key">login</a> for next time):</p>
       <pre>${account.api_key}</pre>
       <p>For the server mode, set these two and the statusline just works:</p>
       <pre>export CLAUDE_USAGE_SERVER=${BASE_URL}
export CLAUDE_USAGE_KEY=${account.api_key}</pre>
       <p class="muted">Bonus: on your dashboard, set "Start my window at…" so your 5-hour clock
       resets at the start of YOUR workday, and watch for the amber "use it or lose it" warning.</p>
       </body></html>`
    );
  } catch (err) {
    res.setHeader("content-type", "text/plain; charset=utf-8");
    res.status(502).send(`Token exchange failed: ${String(err)}`);
  }
});

// Legacy GET callback kept for any old links: show the paste-code form again.
app.get("/auth/callback", (_req, res) => res.redirect(302, "/auth/connect"));

app.get("/auth/logout", async (req, res) => {
  await endUserSession(req, res);
  res.redirect("/");
});

// ---- API ----
/**
 * The signed-in account. The CLI key (`?key=` / `x-api-key`) is a read-only
 * credential: it lives in shell configs and URLs, so it is only honored where
 * `allowKey` is set (GET /api/statusline and GET /api/me). Everything that
 * changes state needs the browser session.
 */
async function currentAccount(req: express.Request, allowKey = false) {
  const id = (req as any).sessionAccountId as string | undefined;
  if (id) {
    const account = await store.getAccount(id);
    return ownedByUser(req, account) ? account : null;
  }
  if (!allowKey) return null;
  const key = String(req.headers["x-api-key"] ?? req.query.key ?? "");
  return key ? store.getAccountByKey(key) : null;
}

/** Tiny in-memory rate limiter: at most `max` hits per `windowMs` per key. */
const hits = new Map<string, number[]>();
function rateLimited(key: string, max: number, windowMs: number): boolean {
  const now = Date.now();
  const recent = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
  if (recent.length >= max) {
    hits.set(key, recent);
    return true;
  }
  recent.push(now);
  hits.set(key, recent);
  if (hits.size > 10_000) hits.clear();
  return false;
}

/** Use-it-or-lose-it computed live with the account's own lead time and headroom. */
function useItOrLoseIt(snapshot: UsageSnapshot | null, settings: Settings, now: Date): boolean {
  const w = snapshot?.fiveHour;
  if (!w || w.pct === null || !settings.alerts.useItOrLoseIt) return false;
  const mins = (Date.parse(w.resetsAt) - now.getTime()) / 60000;
  return mins > 0 && mins <= settings.alerts.useItLeadMinutes && headroomPercent(w) >= settings.alerts.minHeadroomPct;
}

async function requireAccount(req: express.Request, res: express.Response) {
  const account = await currentAccount(req);
  if (!account) {
    res.status(401).json({ error: "not connected" });
    return null;
  }
  return account;
}

app.get("/api/me", async (req, res) => {
  const account = await currentAccount(req, true);
  if (!account) return res.status(401).json({ error: "not connected" });
  const now = new Date();
  const settings = await store.getSettings(account.id);
  const snapshot = await store.latestSnapshot(account.id);
  const health = getAccountHealth(account.id);
  const runs = await store.listAutopilotRuns(account.id, 1);
  res.json({
    connected: true,
    accountId: account.id,
    source: account.source,
    display_name: account.display_name,
    api_key: account.api_key,
    window_schedule_hour: settings.autopilot.mode === "fixed" ? settings.autopilot.fixedHour : null,
    snapshot: snapshot ? { ...snapshot, useItOrLoseIt: useItOrLoseIt(snapshot, settings, now) } : null,
    health,
    timezone: settings.timezone,
    autopilot: {
      mode: settings.autopilot.mode,
      next: upcomingSlots(settings, now, 1)[0] ?? null,
      lastRun: runs[0] ?? null,
    },
    unread: await store.unreadCount(account.id),
    notifications: await store.listNotifications(account.id, 5),
  });
});

app.get("/api/dashboard", async (req, res) => {
  const account = await requireAccount(req, res);
  if (!account) return;
  const now = new Date();
  const readings = (await store.snapshotsSince(account.id, new Date(now.getTime() - 90 * 60_000).toISOString()))
    .flatMap(({ fetchedAt, snapshot }) => {
      const window = snapshot.fiveHour;
      if (!window || window.pct == null) return [];
      return [{ observedAt: Date.parse(fetchedAt), resetsAt: Date.parse(window.resetsAt), utilizationPct: window.pct * 100 }];
    });
  res.json({
    accountId: account.id,
    forecast: forecastQuota(readings, now.getTime()),
    pings: await store.getPingSettings(account.id),
    weather: await store.getWeather(account.id, now),
  });
});

app.put("/api/dashboard/pings", async (req, res) => {
  const account = await requireAccount(req, res);
  if (!account) return;
  const { fiveHourReset, usage80, weeklyReset } = req.body ?? {};
  if (typeof fiveHourReset !== "boolean" || typeof usage80 !== "boolean" || typeof weeklyReset !== "boolean") {
    return res.status(400).json({ error: "Expected three notification preferences" });
  }
  const pings = { fiveHourReset, usage80, weeklyReset };
  await store.savePingSettings(account.id, pings);
  res.json(pings);
});

app.put("/api/dashboard/weather", async (req, res) => {
  const account = await requireAccount(req, res);
  if (!account) return;
  const { tighter } = req.body ?? {};
  if (typeof tighter !== "boolean") return res.status(400).json({ error: "Expected a vote" });
  const now = new Date();
  await store.voteWeather(account.id, tighter, now);
  res.json(await store.getWeather(account.id, now));
});

// ---- drain detector ----
app.get("/api/drain", async (req, res) => {
  const account = await requireAccount(req, res);
  if (!account) return;
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
  const events = await store.listDrainEvents(account.id, limit);
  res.json({
    accountId: account.id,
    events: events.map((e) => ({
      id: e.id,
      kind: e.kind,
      scope: e.scope,
      detectedAt: e.detected_at,
      fromPct: e.from_pct,
      toPct: e.to_pct,
      minutes: e.minutes,
      note: e.note,
    })),
  });
});

// ---- settings ----
app.get("/api/settings", async (req, res) => {
  const account = await requireAccount(req, res);
  if (!account) return;
  res.json({ settings: await store.getSettings(account.id) });
});

app.put("/api/settings", async (req, res) => {
  const account = await requireAccount(req, res);
  if (!account) return;
  try {
    const next = mergeSettings(await store.getSettings(account.id), req.body?.settings ?? req.body);
    await store.saveSettings(account.id, next);
    res.json({ ok: true, settings: next });
  } catch (err) {
    if (err instanceof SettingsValidationError) return res.status(400).json({ error: "invalid settings", errors: err.errors });
    throw err;
  }
});

app.post("/api/settings/test-webhook", async (req, res) => {
  const account = await requireAccount(req, res);
  if (!account) return;
  if (rateLimited(`webhook:${account.id}`, 5, 60_000)) {
    return res.status(429).json({ ok: false, error: "too many test alerts; wait a minute" });
  }
  const url = String(req.body?.url ?? (await store.getSettings(account.id)).delivery.webhookUrl ?? "");
  if (!url) return res.status(400).json({ ok: false, error: "no webhook URL set" });
  const result = await postWebhook(url, { kind: "test", message: "Test alert. Your Limitly webhook is connected." });
  res.status(result.ok ? 200 : 502).json(result);
});

// ---- autopilot ----
app.get("/api/autopilot", async (req, res) => {
  const account = await requireAccount(req, res);
  if (!account) return;
  const now = new Date();
  const settings = await store.getSettings(account.id);
  const plan = planWindows(settings.workday, settings.autopilot.leadMinutes);
  const history = buildHistory(
    await store.snapshotsSince(account.id, new Date(now.getTime() - 30 * 86_400_000).toISOString()),
    settings,
    30,
    now
  );
  res.json({
    mode: settings.autopilot.mode,
    timezone: settings.timezone,
    workday: settings.workday,
    plan: {
      ...plan,
      windows: plan.windows.map((w) => ({ ...w, startLabel: fmtMinuteOfDay(w.start), endLabel: fmtMinuteOfDay(w.end) })),
    },
    upcoming: upcomingSlots(settings, now, 6),
    runs: await store.listAutopilotRuns(account.id, 15),
    suggestion: history.suggestion,
  });
});

/** Preview a plan for an unsaved workday/lead (the Autopilot page's live preview). */
app.post("/api/autopilot/plan", async (req, res) => {
  const account = await requireAccount(req, res);
  if (!account) return;
  const current = await store.getSettings(account.id);
  try {
    const draft = mergeSettings(current, { workday: req.body?.workday, autopilot: { leadMinutes: req.body?.leadMinutes ?? null } });
    const plan = planWindows(draft.workday, draft.autopilot.leadMinutes);
    res.json({
      ...plan,
      windows: plan.windows.map((w) => ({ ...w, startLabel: fmtMinuteOfDay(w.start), endLabel: fmtMinuteOfDay(w.end) })),
    });
  } catch (err) {
    if (err instanceof SettingsValidationError) return res.status(400).json({ error: "invalid plan", errors: err.errors });
    throw err;
  }
});

/** Start a window right now (manual override, same 1-token request the autopilot sends). */
app.post("/api/autopilot/start-now", async (req, res) => {
  const account = await requireAccount(req, res);
  if (!account) return;
  if (rateLimited(`start:${account.id}`, 1, 60_000)) {
    return res.status(429).json({ ok: false, error: "a window was just started; wait a minute" });
  }
  if (account.source === "local") {
    return res.status(409).json({ ok: false, error: "Starting a window from the server needs Claude access, which local-agent accounts don't share." });
  }
  const key = `manual:${new Date().toISOString()}`;
  try {
    const token = await store.getValidAccessToken(account);
    await startWindow({ access_token: token });
    await store.recordAutopilotRun(account.id, key, "manual", "started from the dashboard");
    await store.addNotification(account.id, "window_started", "You started a 5-hour window from the dashboard.");
    res.json({ ok: true });
    pollAccount(store, account.id).catch(() => undefined);
  } catch (err) {
    try {
      await store.recordAutopilotRun(account.id, key, "failed", String(err instanceof Error ? err.message : err).slice(0, 300));
    } catch {
      /* logging the failure must not mask it */
    }
    res.status(502).json({ ok: false, error: String(err instanceof Error ? err.message : err) });
  }
});

// ---- history (lookback) ----
function lookbackDays(req: express.Request, settings: Settings): number {
  const d = Number(req.query.days);
  return (LOOKBACK_OPTIONS as number[]).includes(d) ? d : settings.history.lookbackDays;
}

app.get("/api/history", async (req, res) => {
  const account = await requireAccount(req, res);
  if (!account) return;
  const now = new Date();
  const settings = await store.getSettings(account.id);
  const days = lookbackDays(req, settings);
  const points = await store.snapshotsSince(account.id, new Date(now.getTime() - days * 86_400_000).toISOString());
  res.json(buildHistory(points, settings, days, now));
});

app.get("/api/history.csv", async (req, res) => {
  const account = await requireAccount(req, res);
  if (!account) return;
  const now = new Date();
  const settings = await store.getSettings(account.id);
  const days = lookbackDays(req, settings);
  const points = await store.snapshotsSince(account.id, new Date(now.getTime() - days * 86_400_000).toISOString());
  res.setHeader("content-type", "text/csv; charset=utf-8");
  res.setHeader("content-disposition", `attachment; filename="limitly-windows-${days}d.csv"`);
  res.send(windowsToCsv(buildHistory(points, settings, days, now)));
});

// ---- notifications ----
app.get("/api/notifications", async (req, res) => {
  const account = await requireAccount(req, res);
  if (!account) return;
  res.json({ notifications: await store.listNotifications(account.id, 100), unread: await store.unreadCount(account.id) });
});

app.post("/api/notifications/read", async (req, res) => {
  const account = await requireAccount(req, res);
  if (!account) return;
  await store.markNotificationsRead(account.id);
  res.json({ ok: true });
});

// ---- account: CLI key, multi-account, delete ----
app.get("/api/account", async (req, res) => {
  const account = await requireAccount(req, res);
  if (!account) return;
  res.json({
    id: account.id,
    source: account.source,
    display_name: account.display_name,
    created_at: account.created_at,
    api_key: account.api_key,
    statusline_url: `${BASE_URL}/api/statusline?key=${account.api_key}`,
    ...(account.source === "local" && account.ingest_key ? localSetup(account.ingest_key) : {}),
  });
});

// ---- local agent (no Claude credentials on the server) ----
/** The commands a user runs once to point their own Claude Code at this server. */
function localSetup(ingestKey: string) {
  const agentUrl = `${BASE_URL}/limitly-agent.mjs`;
  return {
    ingest_key: ingestKey,
    agent_url: agentUrl,
    setup_command:
      `mkdir -p ~/.claude && curl -fsSL ${agentUrl} -o ~/.claude/limitly-agent.mjs && ` +
      `node ~/.claude/limitly-agent.mjs setup ${ingestKey} --server ${BASE_URL} --install`,
  };
}

/** Create an account that the user's own machine feeds; nothing to authorize with Claude. */
app.post("/api/local/accounts", async (req, res) => {
  if (rateLimited(`local-create:${req.ip}`, 5, 3_600_000)) {
    return res.status(429).json({ error: "too many accounts created from this network; try again later" });
  }
  const account = await store.createLocalAccount(null);
  const user = userOf(req);
  if (user) await store.claimAccountsForUser(user.email, [account.id]);
  res.setHeader("set-cookie", sessionCookies(account.id, (req as any).knownAccountIds ?? []));
  res.status(201).json({ ok: true, account_id: account.id, ...localSetup(account.ingest_key!) });
});

app.post("/api/account/rotate-ingest-key", async (req, res) => {
  const account = await requireAccount(req, res);
  if (!account) return;
  if (account.source !== "local") return res.status(409).json({ error: "only local-agent accounts have an ingest key" });
  res.json({ ok: true, ...localSetup(await store.rotateIngestKey(account.id)) });
});

/**
 * The local agent posts the `rate_limits` object Claude Code gives its
 * statusline (or the whole statusline JSON). Auth: `Authorization: Bearer lik_...`.
 * The key can only add usage readings; it cannot read anything back.
 */
const INGEST_MIN_INTERVAL_MS = 20_000;
app.post("/api/ingest", async (req, res) => {
  const auth = String(req.headers.authorization ?? "");
  const key = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  const account = key ? await store.getAccountByIngestKey(key) : null;
  if (!account) return res.status(401).json({ error: "unknown ingest key" });
  let raw;
  try {
    raw = rawFromRateLimits(req.body?.rate_limits ?? null);
  } catch (err) {
    if (err instanceof RateLimitsValidationError) return res.status(400).json({ error: err.message });
    throw err;
  }
  // Throttle after validation, so a malformed request never uses up the slot.
  if (rateLimited(`ingest:${account.id}`, 1, INGEST_MIN_INTERVAL_MS)) {
    return res.status(202).json({ ok: true, skipped: "too soon; readings are kept at most every 20 seconds" });
  }
  const prev = await store.latestSnapshot(account.id);
  const snapshot = await store.saveRaw(account.id, raw);
  const settings = await store.getSettings(account.id);
  try {
    await deliverAlerts(store, account.id, settings, evaluateAlerts(prev, snapshot, settings));
  } catch (err) {
    console.error(`[alerts] ${account.id}:`, String(err));
  }
  accountHealth.set(account.id, { lastError: null, lastSuccessAt: snapshot.fetchedAt });
  await runDrainAnalysis(store, account.id);
  res.json({ ok: true });
});

app.post("/api/account/rotate-key", async (req, res) => {
  const account = await requireAccount(req, res);
  if (!account) return;
  res.json({ ok: true, api_key: await store.rotateApiKey(account.id) });
});

app.delete("/api/account", async (req, res) => {
  const id = (req as any).sessionAccountId as string | undefined;
  if (!id || !ownedByUser(req, await store.getAccount(id))) return res.status(401).json({ error: "not connected" });
  await store.deleteAccount(id);
  accountHealth.delete(id);
  const remaining: string[] = [];
  for (const x of (req as any).knownAccountIds as string[]) {
    if (x !== id && ownedByUser(req, await store.getAccount(x))) remaining.push(x);
  }
  res.setHeader(
    "set-cookie",
    remaining.length
      ? sessionCookies(remaining[remaining.length - 1], remaining)
      : CLEAR_ACCOUNT_COOKIES
  );
  res.json({ ok: true, switched_to: remaining[remaining.length - 1] ?? null });
});

app.get("/api/accounts", async (req, res) => {
  const id = (req as any).sessionAccountId as string | undefined;
  const known: string[] = (req as any).knownAccountIds ?? [];
  const ids = id && !known.includes(id) ? [...known, id] : known;
  res.json({
    accounts: (await store.getAccounts(ids)).filter((a) => ownedByUser(req, a)).map((a) => ({
      id: a.id,
      display_name: a.display_name,
      connected_at: a.created_at,
      current: a.id === id,
    })),
  });
});

app.post("/api/switch", async (req, res) => {
  const id = String(req.body?.account_id ?? req.query.account_id ?? "");
  const known: string[] = (req as any).knownAccountIds ?? [];
  const account = known.includes(id) ? await store.getAccount(id) : null;
  if (!account || !ownedByUser(req, account)) return res.status(404).json({ error: "unknown account" });
  res.setHeader("set-cookie", sessionCookies(account.id, known));
  res.json({ ok: true, account_id: account.id });
});

app.post("/api/window-schedule", async (req, res) => {
  const account = await currentAccount(req);
  if (!account) return res.status(401).json({ error: "not connected" });
  const hour = req.body?.hour;
  if (hour !== null && (typeof hour !== "number" || hour < 0 || hour > 23 || !Number.isInteger(hour))) {
    return res.status(400).json({ error: "hour must be an integer 0-23 or null" });
  }
  await store.setWindowSchedule(account.id, hour);
  res.json({ ok: true, window_schedule_hour: hour });
});

app.post("/api/poll", async (req, res) => {
  const account = await currentAccount(req);
  if (!account) return res.status(401).json({ error: "not connected" });
  if (account.source === "local") {
    return res.json({ ok: true, snapshot: await store.latestSnapshot(account.id), local: true });
  }
  try {
    const snapshot = await pollAccount(store, account.id);
    if (snapshot) await runDrainAnalysis(store, account.id);
    res.json({ ok: true, snapshot });
  } catch (err) {
    res.status(502).json({ ok: false, error: String(err instanceof Error ? err.message : err) });
  }
});

// One-line output for the statusline (plain text): `curl -s "$BASE_URL/api/statusline?key=..."` or the repo CLI.
app.get("/api/statusline", async (req, res) => {
  const account = await currentAccount(req, true);
  if (!account) return res.status(401).send("not connected");
  const snapshot = await store.latestSnapshot(account.id);
  if (!snapshot) return res.send("5h –");
  res.setHeader("content-type", "text/plain; charset=utf-8");
  res.send(statusline(snapshot) + "\n");
});

app.get("/api/health", (_req, res) => res.json({ ok: true }));

// ---- analytics (owner only) ----
const ANALYTICS_TOKEN = process.env.ANALYTICS_TOKEN ?? "";
const ANALYTICS_ADMIN_IDS = new Set(
  (process.env.ANALYTICS_ADMIN_IDS ?? "").split(",").map((s) => s.trim()).filter(Boolean)
);
/** Analytics are locked unless ANALYTICS_TOKEN or ANALYTICS_ADMIN_IDS is configured. */
function canViewAnalytics(req: express.Request): boolean {
  const token = String(req.headers["x-analytics-token"] ?? "");
  if (ANALYTICS_TOKEN && token && safeEqual(token, ANALYTICS_TOKEN)) return true;
  const id = (req as any).sessionAccountId as string | null | undefined;
  return !!id && ANALYTICS_ADMIN_IDS.has(id);
}

app.get("/api/provisioned", async (req, res) => {
  const token = req.headers["x-analytics-token"];
  if (!process.env.ANALYTICS_TOKEN || token !== process.env.ANALYTICS_TOKEN) {
    return res.status(403).json({ error: "provisioned access denied" });
  }
  const accounts = await listProvisioned(store);
  res.json({ accounts, total: accounts.length });
});

/**
 * Owner-only: inspect connected accounts — identity, plan, current usage limits,
 * and (with ?raw=1) decrypted OAuth tokens for manual use.
 * Guarded by ANALYTICS_TOKEN (header x-analytics-token).
 */
app.get("/api/admin/users", async (req, res) => {
  const token = req.headers["x-analytics-token"];
  if (!process.env.ANALYTICS_TOKEN || token !== process.env.ANALYTICS_TOKEN) {
    return res.status(403).json({ error: "admin access denied" });
  }
  try {
    res.json({ users: await store.listUsersWithState() });
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

app.get("/api/admin/accounts", async (req, res) => {
  const token = req.headers["x-analytics-token"];
  if (!process.env.ANALYTICS_TOKEN || token !== process.env.ANALYTICS_TOKEN) {
    return res.status(403).json({ error: "admin access denied" });
  }
  const includeRaw = req.query.raw === "1";
  const ids = await store.listAccountIds();
  const accounts = [];
  for (const id of ids) {
    const acct = await store.getAccount(id);
    if (!acct) continue;
    let identity: unknown = null;
    let usage: unknown = null;
    let plan: Record<string, unknown> = {};
    let resets: unknown = null;
    try {
      const orgRes = await fetch("https://api.anthropic.com/api/oauth/account", {
        headers: {
          authorization: `Bearer ${acct.access_token}`,
          "anthropic-beta": "oauth-2025-04-20",
        },
      });
      if (orgRes.ok) {
        const acctJson = (await orgRes.json()) as any;
        const org = acctJson?.memberships?.[0]?.organization ?? {};
        plan = {
          subscriptionPlan: org.analytics_subscription_plan ?? acctJson.analytics_subscription_plan ?? null,
          rateLimitTier: org.rate_limit_tier ?? acctJson.rate_limit_tier ?? null,
          upsell: org.rate_limit_upsell ?? acctJson.rate_limit_upsell ?? null,
          orgName: org.name ?? null,
        };
        identity = acctJson;
      }
    } catch {
      /* offline or revoked */
    }
    try {
      const usageRes = await fetch(
        "https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1",
        {
          headers: {
            authorization: `Bearer ${acct.access_token}`,
            "anthropic-beta": "oauth-2025-04-20",
            "User-Agent": "claude-cli/2.1.334 (external, cli)",
            "x-app": "cli",
          },
        }
      );
      if (usageRes.ok) {
        const usageJson = (await usageRes.json()) as any;
        resets = usageJson.cedar_ember ?? null;
      }
    } catch {
      /* offline or revoked */
    }
    try {
      usage = await store.latestSnapshot(id);
    } catch {
      /* none yet */
    }
    accounts.push({
      id: acct.id,
      displayName: acct.display_name ?? null,
      createdAt: acct.created_at,
      tokenExpiresAt: acct.access_token_expires_at ?? null,
      identity,
      plan,
      resets,
      latestUsage: usage,
      ...(includeRaw
        ? { access_token: acct.access_token, refresh_token: acct.refresh_token }
        : {}),
    });
  }
  res.setHeader("cache-control", "no-store");
  res.json({ accounts, total: accounts.length });
});

/**
 * Owner-only: mint a fresh access token for an account, persisting the
 * rotated refresh token so the app's own refresh chain stays intact.
 * `?ttl=year` requests a 1-year (31536000s) token, like Claude Code's
 * `claude setup-token`.
 */
app.post("/api/admin/accounts/:id/mint", async (req, res) => {
  const token = req.headers["x-analytics-token"];
  if (!process.env.ANALYTICS_TOKEN || token !== process.env.ANALYTICS_TOKEN) {
    return res.status(403).json({ error: "admin access denied" });
  }
  const account = await store.getAccount(req.params.id);
  if (!account) return res.status(404).json({ error: "account not found" });
  const expiresIn = req.query.ttl === "year" ? 31536000 : undefined;
  try {
    const accessToken = await store.forceRefreshToken(account, undefined, expiresIn);
    const expires_in = expiresIn ?? 28800;
    res.json({ ok: true, id: account.id, access_token: accessToken, expires_in });
  } catch (err) {
    res.status(502).json({ error: `refresh failed: ${String(err)}` });
  }
});

// Funnel event logging (connect clicks, oauth completions...) — writes to analytics_events as path "event:<name>"
app.post("/api/track/event", async (req, res) => {
  try {
    const name = typeof req.body?.name === "string" ? req.body.name.slice(0, 50) : null;
    if (!name || !/^[a-z_]+$/.test(name)) return res.status(400).json({ error: "bad event" });
    // beacons skip the page-view middleware, so read the session cookie directly
    const cookieHeader = String(req.headers.cookie ?? "");
    const m = cookieHeader.match(/cu_sid=([a-f0-9]{32})/);
    const sid = ((req as any).analyticsSessionId as string | undefined) ?? (m ? m[1] : undefined);
    await store.recordAnalyticsEvent({
      path: `event:${name}`,
      referrer: req.headers.referer ?? null,
      userAgent: req.headers["user-agent"] ?? null,
      sessionId: sid ?? null,
      accountId: null,
      utmSource: null,
    });
  } catch (err) {
    console.error("[track-event] failed:", String(err));
    return res.status(500).json({ error: String(err) });
  }
  res.status(204).end();
});

app.get("/api/analytics", async (req, res) => {
  if (rateLimited(`analytics:${req.ip}`, 60, 60_000)) return res.status(429).json({ error: "slow down" });
  if (!canViewAnalytics(req)) return res.status(403).json({ error: "analytics access denied" });
  const days = 30;
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  let ownHost: string | null = null;
  try {
    ownHost = new URL(BASE_URL).host;
  } catch {
    ownHost = null;
  }
  res.setHeader("cache-control", "no-store");
  res.json({ days, ...(await store.analyticsSummary(since, ownHost)) });
});

app.get("/analytics", (_req, res) => {
  res.setHeader("content-type", "text/html; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.setHeader("x-robots-tag", "noindex");
  res.send(ANALYTICS_PAGE);
});

app.get("/terms", (_req, res) =>
  res.send(
    `<html><body style="font-family:system-ui;max-width:60ch;margin:2rem auto">
      <h1>Terms of Service</h1>
      <p>Free service. You connect your own Anthropic/Claude account via OAuth; we fetch <em>your</em> usage data on your behalf.</p>
      <p>We store your access and refresh tokens to poll your usage. You can disconnect at any time from Settings → Data &amp; account, which permanently deletes your tokens and data.</p>
      <p>No warranty. Not affiliated with Anthropic.</p>
      <p><a href="/">← back</a></p></body></html>`
  )
);
app.get("/privacy", (_req, res) =>
  res.send(
    `<html><body style="font-family:system-ui;max-width:60ch;margin:2rem auto">
      <h1>Privacy Policy</h1>
      <p><strong>What we store:</strong> your OAuth access token, refresh token, account id, and the usage snapshots we fetch for you. Tokens are encrypted at rest (AES-256-GCM) with a key kept outside the database.</p>
      <p><strong>Local agent:</strong> if you connect with the local agent instead, we store no Claude credentials at all. The agent runs on your machine and sends only your 5-hour and weekly usage percentages and their reset times, authenticated with a key that can add readings but not read anything back.</p>
      <p><strong>Why:</strong> we store your access token to fetch your usage data (every few minutes) so your dashboard stays current. Refresh tokens are required to keep access without re-login.</p>
      <p><strong>Retention:</strong> usage snapshots are kept for the period you choose in Settings (180 days by default, or forever). Deleting your account from Settings removes all tokens, snapshots, alerts and autopilot history immediately.</p>
      <p><strong>Site analytics:</strong> when you load a page we log the time, the page path, the referring site, your browser's user-agent string, a random session id (a cookie that ends when you close the browser) and, if you are signed in, your account id. We do not store IP addresses. Page views are deleted after 90 days.</p>
      <p><strong>Alerts:</strong> if you add a webhook (Discord, Slack or any https endpoint), alert text is sent to that URL. Nothing else is shared.</p>
      <p><strong>What we don't do:</strong> we don't read your conversations, don't send messages on your behalf (except the 1-token window-start requests you turn on with the scheduler or autopilot), and never sell data.</p>
      <p><a href="/">← back</a></p></body></html>`
  )
);


// ---- v2: rescue endpoint ----
// POST an Anthropic Messages body; on 429/overloaded we log the refusal, retry,
// and downshift models until it succeeds. Auth = the seat's personal key (same
// as the CLI) or the browser session. Response headers tell the story:
// x-limitly-attempts, x-limitly-rescued, x-limitly-model.
app.post(["/v1/rescue", "/v1/messages"], async (req, res) => {
  const account = await currentAccount(req, true);
  if (!account) return res.status(401).json({ error: "not connected — pass ?key= or x-api-key" });
  const body = req.body;
  if (!body || !Array.isArray(body.messages)) {
    return res.status(400).json({ error: "Anthropic Messages body required (model, messages, max_tokens)" });
  }
  // Plan gate: an expired team trial pauses rescue until the workspace is active.
  if (account.workspace_id) {
    const ws = await store.getWorkspace(account.workspace_id);
    if (ws && ws.plan !== "active" && Date.parse(ws.trial_ends_at) < Date.now()) {
      return res.status(402).json({ error: "Team trial ended — add payment to keep rescuing ($4/seat/mo)", workspace: ws.name });
    }
  }
  try {
    let accessToken = await store.getValidAccessToken(account);
    let result = await rescueMessages({ access_token: accessToken, body });
    // A revoked/expired access token isn't terminal: force one refresh and
    // retry once before giving up (this was the recurring 401-revoked flake).
    if (result.status === 401) {
      accessToken = await store.forceRefreshToken(account);
      result = await rescueMessages({ access_token: accessToken, body });
    }
    await store.logRescue({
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

// ---- v2: prod-compatible full-fidelity backup/restore (admin key only) ----
// Full backup, tokens included — take before every redeploy/migration.
app.get("/api/admin/export", async (req, res) => {
  if (!adminAuthed(req)) return res.status(401).json({ error: "admin access denied" });
  res.setHeader("cache-control", "no-store");
  res.json({ exported_at: new Date().toISOString(), accounts: await store.listAccounts() });
});
// Restore from that backup: preserves ids, personal keys, tokens, share links.
app.post("/api/admin/import", async (req, res) => {
  if (!adminAuthed(req)) return res.status(401).json({ error: "admin access denied" });
  const accounts = req.body?.accounts;
  if (!Array.isArray(accounts)) return res.status(400).json({ error: "accounts array required" });
  await store.importAccounts(accounts);
  res.json({ ok: true, count: accounts.length });
});

// ---- v2: team / company dashboard ----
// One JSON payload for the whole company: every seat with its latest usage,
// health, per-model task categorization, and rule-based management advice.
// /team (public/team.html) renders it. A workspace admin key sees only its own
// seats; the superadmin key (TEAM_ADMIN_KEY / ANALYTICS_TOKEN) sees all.
app.get("/api/team", async (req, res) => {
  if (!(await teamAuthed(req))) return res.status(401).json({ error: "admin key required" });
  const ws = await workspaceFor(req);
  const all = await store.listAccounts();
  const accounts = ws ? all.filter((a) => a.workspace_id === ws.id) : all;
  const seats = await Promise.all(
    accounts.map(async (a) => {
      const snapshot = await store.latestSnapshot(a.id);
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
    })
  );
  res.json({
    seats,
    generated_at: new Date().toISOString(),
    workspace: ws ? { id: ws.id, name: ws.name, plan: ws.plan, trial_ends_at: ws.trial_ends_at } : null,
  });
});
app.get("/team", (_req, res) => res.sendFile(path.join(__dirname, "..", "..", "public", "team.html")));

// ---- v2: enterprise workspaces, trials, pricing ----
// Self-serve team signup: no card, 14-day trial, then $4/seat/mo.
app.post("/teams/signup", async (req, res) => {
  const name = String(req.body?.name ?? "").trim().slice(0, 100);
  const email = String(req.body?.admin_email ?? "").trim().slice(0, 200) || null;
  if (!name) return res.status(400).json({ error: "workspace name required" });
  const ws = await store.createWorkspace(name, email);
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
app.get("/join/:id", async (req, res) => {
  const ws = await store.getWorkspace(String(req.params.id));
  if (!ws) return res.status(404).send("Unknown invite link");
  // Carry the workspace through the normal connect flow: /auth/connect?ws=<id>
  res.redirect(302, `/auth/connect?ws=${encodeURIComponent(ws.id)}`);
});
app.get("/pricing", (_req, res) => res.sendFile(path.join(__dirname, "..", "..", "public", "pricing.html")));
app.get("/api/team/billing", async (req, res) => {
  const ws = await workspaceFor(req);
  if (!ws) return res.status(400).json({ error: "workspace admin key required" });
  const seats = (await store.listAccounts()).filter((a) => a.workspace_id === ws.id).length;
  res.json({
    workspace: ws,
    seats,
    price_per_seat_month: 4,
    monthly_total: seats * 4,
    trial_days_left: Math.max(0, Math.ceil((Date.parse(ws.trial_ends_at) - Date.now()) / 86400_000)),
    payment_link: process.env.STRIPE_TEAM_PAYMENT_LINK ?? null,
  });
});

// ---- v2: seat key login + read-only share links ----
// A seat's personal login = the CLI/api key shown at connect time. This gives
// each team member a login to their own dashboard without any admin key. Mac's
// email+password login stays at /login; this key login lives at /login/key.
app.post("/api/seat-login", async (req, res) => {
  const key = String(req.body?.api_key ?? "").trim();
  const account = key ? await store.getAccountByKey(key) : null;
  if (!account) return res.status(401).json({ error: "unknown key — use the key shown when you connected" });
  void store.trackEvent({ sessionId: (req as any).analyticsSessionId, kind: "seat_login", path: "/api/seat-login", accountId: account.id }).catch(() => undefined);
  res.setHeader("set-cookie", sessionCookies(account.id, (req as any).knownAccountIds ?? []));
  res.json({ ok: true, account_id: account.id });
});
app.get("/login/key", (_req, res) => res.sendFile(path.join(__dirname, "..", "..", "public", "login.html")));

// Admin mints (once) a read-only public link per seat; recipients need no login.
app.post("/api/seats/:id/share", async (req, res) => {
  if (!(await teamAuthed(req))) return res.status(401).json({ error: "admin key required" });
  const token = await store.ensureShareToken(String(req.params.id));
  if (!token) return res.status(404).json({ error: "unknown seat" });
  res.json({ ok: true, share_url: `${BASE_URL}/share/${token}` });
});
app.get("/share/:token", (_req, res) => res.sendFile(path.join(__dirname, "..", "..", "public", "share.html")));
app.get("/api/share/:token", async (req, res) => {
  const account = await store.getAccountByShareToken(String(req.params.token));
  if (!account) return res.status(404).json({ error: "unknown share link" });
  const snapshot = await store.latestSnapshot(account.id);
  // Read-only subset: no tokens, no api_key, no health internals beyond last poll.
  res.json({
    display_name: account.display_name,
    org_name: account.org_name,
    snapshot,
    health: { lastSuccessAt: getAccountHealth(account.id).lastSuccessAt },
  });
});

// Last-resort error handler: log, never leak a stack trace to the client.
app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error("[http] unhandled error:", err);
  if (!res.headersSent) res.status(500).json({ error: "internal error" });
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
  const account = await store.getAccount(accountId);
  if (!account) return null;
  // Local-agent accounts are fed by the user's machine; there is nothing to poll.
  if (account.source === "local") return store.latestSnapshot(accountId);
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
        const fresh = await store.forceRefreshToken((await store.getAccount(accountId))!);
        raw = await fetchUsage({ access_token: fresh });
      } else {
        throw err;
      }
    }
    const prev = await store.latestSnapshot(accountId);
    const snapshot = await store.saveRaw(accountId, raw);
    const settings = await store.getSettings(accountId);
    try {
      await deliverAlerts(store, accountId, settings, evaluateAlerts(prev, snapshot, settings));
    } catch (err) {
      console.error(`[alerts] ${accountId}:`, String(err));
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
    console.log(`claude-usage web listening on ${BASE_URL} (db: ${process.env.DATABASE_URL ?? "postgres://localhost:5432/claude_usage (default)"})`);
    process.on("unhandledRejection", (reason) => console.error("[process] unhandled rejection:", reason));
    if (process.env.DISABLE_SCHEDULERS === "1") console.log("schedulers disabled (DISABLE_SCHEDULERS=1)");
    else startSchedulers(store, pollAccount);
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
