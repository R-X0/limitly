/**
 * SQLite storage (better-sqlite3). Refresh tokens are single-use and rotate,
 * so token swaps go through a transaction: both tokens are replaced atomically.
 */
import Database from "better-sqlite3";
import { randomBytes } from "node:crypto";
import { refreshTokens } from "./oauth";
import type { OAuthTokens, RawUsage, UsageSnapshot } from "./types";
import { parseUsage } from "./usage";

/** Anthropic OAuth access tokens live ~8h (expires_in 28800). When the token
 *  response omits expires_in we assume 8h rather than NULL — a NULL expiry used
 *  to mean "never refresh proactively", so tokens only healed after a 401. */
function expiryIso(tokens: OAuthTokens): string {
  const seconds = typeof tokens.expires_in === "number" && tokens.expires_in > 0 ? tokens.expires_in : 28800;
  return new Date(Date.now() + seconds * 1000).toISOString();
}

export interface Workspace {
  id: string;
  name: string;
  admin_email: string | null;
  admin_key: string;
  trial_ends_at: string;
  plan: string;
  created_at: string;
}

export interface Account {
  id: string;
  org_id: string | null;
  org_name: string | null;
  display_name: string | null;
  access_token: string;
  refresh_token: string;
  access_token_expires_at: string | null;
  api_key: string;
  share_token: string | null;
  /** Where this seat came from (utm_source / referrer host at connect). */
  source: string | null;
  /** Team workspace this seat belongs to (null = personal). */
  workspace_id: string | null;
  window_schedule_hour: number | null; // local hour (0-23) to fire the window-start ping
  window_fired_for: string | null; // date the ping last fired for
  created_at: string;
}

export interface SnapshotRow {
  account_id: string;
  fetched_at: string;
  data: string; // JSON UsageSnapshot
}

export interface NotificationRow {
  id: number;
  account_id: string;
  kind: string;
  message: string;
  created_at: string;
}

export class Store {
  private db: Database.Database;

  constructor(path: string) {
    this.db = new Database(path);
    this.db.pragma("journal_mode = WAL");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS accounts (
        id TEXT PRIMARY KEY,
        org_id TEXT,
        display_name TEXT,
        access_token TEXT NOT NULL,
        refresh_token TEXT NOT NULL,
        access_token_expires_at TEXT,
        api_key TEXT NOT NULL UNIQUE,
        window_schedule_hour INTEGER,
        window_fired_for TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE IF NOT EXISTS usage_snapshots (
        account_id TEXT NOT NULL REFERENCES accounts(id),
        fetched_at TEXT NOT NULL,
        data TEXT NOT NULL,
        PRIMARY KEY (account_id, fetched_at)
      );
      CREATE TABLE IF NOT EXISTS notifications (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        account_id TEXT NOT NULL REFERENCES accounts(id),
        kind TEXT NOT NULL,
        message TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL DEFAULT (datetime('now')),
        session_id TEXT,
        kind TEXT NOT NULL,          -- pageview | connect_click | oauth_complete | seat_login | statusline | rescue
        path TEXT,
        source TEXT,                 -- utm_source / referrer host
        account_id TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts);
      CREATE INDEX IF NOT EXISTS idx_events_kind ON events(kind);
      CREATE TABLE IF NOT EXISTS rescue_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        account_id TEXT NOT NULL,
        ts TEXT NOT NULL DEFAULT (datetime('now')),
        model_requested TEXT NOT NULL,
        model_served TEXT NOT NULL,
        attempts INTEGER NOT NULL,
        rescued INTEGER NOT NULL,    -- 1 when a refusal was retried into a success
        ok INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS workspaces (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        admin_email TEXT,
        admin_key TEXT NOT NULL UNIQUE,
        trial_ends_at TEXT NOT NULL,
        plan TEXT NOT NULL DEFAULT 'trialing',  -- trialing | active | past_due
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);
    // v2 columns on pre-existing DBs (CREATE TABLE IF NOT EXISTS doesn't alter).
    const cols = this.db.prepare("PRAGMA table_info(accounts)").all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === "org_name")) this.db.exec("ALTER TABLE accounts ADD COLUMN org_name TEXT");
    if (!cols.some((c) => c.name === "share_token")) this.db.exec("ALTER TABLE accounts ADD COLUMN share_token TEXT");
    if (!cols.some((c) => c.name === "source")) this.db.exec("ALTER TABLE accounts ADD COLUMN source TEXT");
    if (!cols.some((c) => c.name === "workspace_id")) this.db.exec("ALTER TABLE accounts ADD COLUMN workspace_id TEXT");
    this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_share_token ON accounts(share_token) WHERE share_token IS NOT NULL");
  }

  close(): void {
    this.db.close();
  }

  createAccount(tokens: OAuthTokens, displayName: string | null, orgId: string | null, source: string | null = null): Account {
    const id = randomBytes(8).toString("hex");
    const apiKey = randomBytes(24).toString("hex");
    const expiresAt = expiryIso(tokens);

    this.db
      .prepare(
        `INSERT INTO accounts (id, org_id, display_name, access_token, refresh_token, access_token_expires_at, api_key, source)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(id, orgId, displayName, tokens.access_token, tokens.refresh_token, expiresAt, apiKey, source);
    return this.getAccount(id)!;
  }

  /** Fill in identity learned after connect (profile lookup): email + org uuid/name. */
  updateIdentity(id: string, displayName: string | null, orgId: string | null, orgName: string | null = null): void {
    this.db
      .prepare(`UPDATE accounts SET display_name = COALESCE(?, display_name), org_id = COALESCE(?, org_id), org_name = COALESCE(?, org_name) WHERE id = ?`)
      .run(displayName, orgId, orgName, id);
  }

  /** Restore full account rows from /api/admin/export (ids and keys preserved). */
  importAccounts(rows: Array<Record<string, unknown>>): void {
    const stmt = this.db.prepare(`INSERT OR REPLACE INTO accounts
      (id, org_id, org_name, display_name, access_token, refresh_token, access_token_expires_at, api_key, share_token, source, created_at)
      VALUES (@id, @org_id, @org_name, @display_name, @access_token, @refresh_token, @access_token_expires_at, @api_key, @share_token, @source, @created_at)`);
    const txn = this.db.transaction((rows2: Array<Record<string, unknown>>) => {
      for (const r of rows2) stmt.run({
        id: r.id, org_id: r.org_id ?? null, org_name: r.org_name ?? null, display_name: r.display_name ?? null,
        access_token: r.access_token, refresh_token: r.refresh_token,
        access_token_expires_at: r.access_token_expires_at ?? null,
        api_key: r.api_key, share_token: r.share_token ?? null, source: r.source ?? null,
        created_at: r.created_at ?? new Date().toISOString(),
      });
    });
    txn(rows);
  }

  // ---- team workspaces (enterprise: trial → $4/seat/mo) ----

  createWorkspace(name: string, adminEmail: string | null, trialDays = 14): Workspace {
    const id = randomBytes(8).toString("hex");
    const adminKey = `wk_${randomBytes(18).toString("hex")}`;
    const trialEnds = new Date(Date.now() + trialDays * 86400_000).toISOString();
    this.db
      .prepare("INSERT INTO workspaces (id, name, admin_email, admin_key, trial_ends_at) VALUES (?, ?, ?, ?, ?)")
      .run(id, name, adminEmail, adminKey, trialEnds);
    return this.getWorkspace(id)!;
  }

  getWorkspace(id: string): Workspace | null {
    return (this.db.prepare("SELECT * FROM workspaces WHERE id = ?").get(id) as Workspace) ?? null;
  }

  getWorkspaceByKey(key: string): Workspace | null {
    return (this.db.prepare("SELECT * FROM workspaces WHERE admin_key = ?").get(key) as Workspace) ?? null;
  }

  setAccountWorkspace(accountId: string, workspaceId: string | null): void {
    this.db.prepare("UPDATE accounts SET workspace_id = ? WHERE id = ?").run(workspaceId, accountId);
  }

  setWorkspacePlan(id: string, plan: string): void {
    this.db.prepare("UPDATE workspaces SET plan = ? WHERE id = ?").run(plan, id);
  }

  /** Find an already-connected account by identity (org uuid first, then email). */
  findByIdentity(email: string | null, orgId: string | null): Account | null {
    if (orgId) {
      const row = this.db.prepare("SELECT * FROM accounts WHERE org_id = ? ORDER BY created_at DESC LIMIT 1").get(orgId) as Account | undefined;
      if (row) return row;
    }
    if (email) {
      return (this.db.prepare("SELECT * FROM accounts WHERE display_name = ? ORDER BY created_at DESC LIMIT 1").get(email) as Account) ?? null;
    }
    return null;
  }

  /** Re-connect of an existing seat: rotate its tokens in place (keeps history,
   *  share links, fleet mapping) instead of creating a duplicate row. */
  reconnect(id: string, tokens: OAuthTokens, source: string | null = null): void {
    const txn = this.db.transaction(() => {
      this.swapTokens(id, tokens);
      if (source) this.db.prepare("UPDATE accounts SET source = COALESCE(source, ?) WHERE id = ?").run(source, id);
    });
    txn();
  }

  // ---- analytics + rescue logging ----

  trackEvent(e: { sessionId?: string | null; kind: string; path?: string | null; source?: string | null; accountId?: string | null }): void {
    this.db
      .prepare("INSERT INTO events (session_id, kind, path, source, account_id) VALUES (?, ?, ?, ?, ?)")
      .run(e.sessionId ?? null, e.kind, e.path ?? null, e.source ?? null, e.accountId ?? null);
  }

  logRescue(e: { accountId: string; modelRequested: string; modelServed: string; attempts: number; rescued: boolean; ok: boolean }): void {
    this.db
      .prepare("INSERT INTO rescue_events (account_id, model_requested, model_served, attempts, rescued, ok) VALUES (?, ?, ?, ?, ?, ?)")
      .run(e.accountId, e.modelRequested, e.modelServed, e.attempts, e.rescued ? 1 : 0, e.ok ? 1 : 0);
  }

  /** Funnel + traffic analytics for /api/analytics. */
  analyticsSummary(days = 30): Record<string, unknown> {
    const since = new Date(Date.now() - days * 86400_000).toISOString();
    const q = (sql: string, ...args: unknown[]) => this.db.prepare(sql).all(...args);
    const one = (sql: string, ...args: unknown[]) => this.db.prepare(sql).get(...args) as any;
    return {
      days,
      since,
      totalVisits: one("SELECT COUNT(*) AS n FROM events WHERE kind='pageview' AND ts>=?", since).n,
      uniqueSessions: one("SELECT COUNT(DISTINCT session_id) AS n FROM events WHERE kind='pageview' AND ts>=?", since).n,
      returningSessions: one(`SELECT COUNT(*) AS n FROM (
          SELECT session_id, COUNT(DISTINCT substr(ts,1,10)) AS d FROM events
          WHERE kind='pageview' AND ts>=? GROUP BY session_id HAVING d>1)`, since).n,
      authenticatedUsers: one("SELECT COUNT(DISTINCT account_id) AS n FROM events WHERE kind='oauth_complete' AND ts>=?", since).n,
      bySource: q(`SELECT COALESCE(source,'(direct)') AS source,
          SUM(kind='pageview') AS visits,
          SUM(kind='connect_click') AS connect_clicks,
          SUM(kind='oauth_complete') AS oauth_completes
        FROM events WHERE ts>=? GROUP BY source ORDER BY visits DESC LIMIT 20`, since),
      daily: q(`SELECT substr(ts,1,10) AS date, COUNT(*) AS visits, COUNT(DISTINCT session_id) AS sessions
        FROM events WHERE kind='pageview' AND ts>=? GROUP BY date ORDER BY date`, since),
      rescue: one(`SELECT COUNT(*) AS requests, COALESCE(SUM(rescued),0) AS rescued,
          COALESCE(SUM(ok),0) AS succeeded, COALESCE(SUM(attempts)-COUNT(*),0) AS refusals
        FROM rescue_events WHERE ts>=?`, since),
    };
  }

  /** Read-only public share token for one seat (created on first use). */
  ensureShareToken(id: string): string | null {
    const acc = this.getAccount(id);
    if (!acc) return null;
    if (acc.share_token) return acc.share_token;
    const token = randomBytes(16).toString("hex");
    this.db.prepare("UPDATE accounts SET share_token = ? WHERE id = ?").run(token, id);
    return token;
  }

  getAccountByShareToken(token: string): Account | null {
    return (this.db.prepare("SELECT * FROM accounts WHERE share_token = ?").get(token) as Account) ?? null;
  }

  getAccount(id: string): Account | null {
    return (this.db.prepare("SELECT * FROM accounts WHERE id = ?").get(id) as Account) ?? null;
  }

  getAccountByKey(apiKey: string): Account | null {
    return (this.db.prepare("SELECT * FROM accounts WHERE api_key = ?").get(apiKey) as Account) ?? null;
  }

  listAccounts(): Account[] {
    return this.db.prepare("SELECT * FROM accounts ORDER BY created_at").all() as Account[];
  }

  /** Atomically swap in a rotated token pair (never lose the new refresh_token). */
  private swapTokens(id: string, tokens: OAuthTokens): void {
    const expiresAt = expiryIso(tokens);
    const txn = this.db.transaction((accountId: string, t: OAuthTokens, exp: string) => {
      this.db
        .prepare(
          `UPDATE accounts SET access_token = ?, refresh_token = ?, access_token_expires_at = ? WHERE id = ?`
        )
        .run(t.access_token, t.refresh_token, exp, accountId);
    });
    txn(id, tokens, expiresAt);
  }

  /**
   * Return a valid access token for the account, refreshing (and persisting
   * the rotated refresh token atomically) when expired or close to expiry.
   */
  async getValidAccessToken(account: Account, fetchImpl?: typeof fetch): Promise<string> {
    // 5-minute margin (was 60s): access tokens live ~8h, and a poll that starts
    // just before expiry can 401 mid-flight otherwise. An unknown expiry
    // (expires_at NULL from legacy rows) also forces a refresh.
    const expiresMs = account.access_token_expires_at !== null
      ? new Date(account.access_token_expires_at).getTime()
      : 0;
    const expired = expiresMs - Date.now() < 300_000;
    if (!expired) return account.access_token;
    return this.forceRefreshToken(account, fetchImpl);
  }

  /**
   * Unconditionally refresh (the API rejected our stored access token — e.g. a
   * 401 on a token the expiry clock still considers valid). Persists the
   * rotated pair atomically and returns the new access token.
   */
  async forceRefreshToken(account: Account, fetchImpl?: typeof fetch): Promise<string> {
    const tokens = await refreshTokens({ refresh_token: account.refresh_token, fetchImpl });
    this.swapTokens(account.id, tokens);
    return tokens.access_token;
  }

  saveSnapshot(accountId: string, snapshot: UsageSnapshot): void {
    this.db
      .prepare("INSERT OR REPLACE INTO usage_snapshots (account_id, fetched_at, data) VALUES (?, ?, ?)")
      .run(accountId, snapshot.fetchedAt, JSON.stringify(snapshot));
    // Retention: snapshots are per-account history for the lookback/team views;
    // 35 days covers the 7/30-day analytics without unbounded growth.
    this.db
      .prepare("DELETE FROM usage_snapshots WHERE account_id = ? AND fetched_at < ?")
      .run(accountId, new Date(Date.now() - 35 * 86400_000).toISOString());
  }

  latestSnapshot(accountId: string): UsageSnapshot | null {
    const row = this.db
      .prepare("SELECT data FROM usage_snapshots WHERE account_id = ? ORDER BY fetched_at DESC LIMIT 1")
      .get(accountId) as { data: string } | undefined;
    return row ? (JSON.parse(row.data) as UsageSnapshot) : null;
  }

  saveRaw(accountId: string, raw: RawUsage, now: Date = new Date()): UsageSnapshot {
    const snapshot = parseUsage(raw, now);
    this.saveSnapshot(accountId, snapshot);
    return snapshot;
  }

  addNotification(accountId: string, kind: string, message: string): void {
    this.db
      .prepare("INSERT INTO notifications (account_id, kind, message) VALUES (?, ?, ?)")
      .run(accountId, kind, message);
  }

  notificationsSince(accountId: string, sinceIso: string): NotificationRow[] {
    return this.db
      .prepare(
        "SELECT * FROM notifications WHERE account_id = ? AND created_at > ? ORDER BY created_at DESC LIMIT 50"
      )
      .all(accountId, sinceIso) as NotificationRow[];
  }

  setWindowSchedule(accountId: string, hour: number | null): void {
    this.db
      .prepare("UPDATE accounts SET window_schedule_hour = ?, window_fired_for = NULL WHERE id = ?")
      .run(hour, accountId);
  }

  /** Account whose window ping should fire at `now` (checked once per minute). */
  dueWindowPing(now: Date): Account | null {
    const hour = now.getHours();
    const today = now.toISOString().slice(0, 10);
    const acct = this.db
      .prepare(
        "SELECT * FROM accounts WHERE window_schedule_hour = ? AND (window_fired_for IS NULL OR window_fired_for != ?)"
      )
      .get(hour, today) as Account | undefined;
    return acct ?? null;
  }

  markWindowFired(accountId: string, date: string): void {
    this.db.prepare("UPDATE accounts SET window_fired_for = ? WHERE id = ?").run(date, accountId);
  }
}
