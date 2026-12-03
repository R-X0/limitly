/**
 * SQLite storage (better-sqlite3). Refresh tokens are single-use and rotate,
 * so token swaps go through a transaction: both tokens are replaced atomically.
 */
import Database from "better-sqlite3";
import { randomBytes } from "node:crypto";
import { refreshTokens } from "./oauth";
import type { OAuthTokens, RawUsage, UsageSnapshot } from "./types";
import { parseUsage } from "./usage";
import { decryptToken, encryptToken, isEncrypted, resolveEncryptionKey } from "./tokenCrypto";
import { DEFAULT_SETTINGS, withDefaults } from "./settings";
import type { Settings } from "./settings";

export interface Account {
  id: string;
  org_id: string | null;
  display_name: string | null;
  access_token: string;
  refresh_token: string;
  access_token_expires_at: string | null;
  api_key: string;
  window_schedule_hour: number | null; // local hour (0-23) to fire the window-start ping
  window_fired_for: string | null; // date the ping last fired for
  created_at: string;
  /**
   * "oauth": the server holds the user's Claude tokens and polls usage.
   * "local": no Claude credentials on the server; the user's own machine
   * pushes rate-limit percentages with `ingest_key`.
   */
  source: AccountSource;
  /** Write-only key the local agent uses to push usage (local accounts only). */
  ingest_key: string | null;
}

export type AccountSource = "oauth" | "local";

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
  dedupe_key: string | null;
  read_at: string | null;
}

export interface AutopilotRunRow {
  id: number;
  account_id: string;
  slot_key: string;
  status: "claimed" | "fired" | "skipped" | "failed" | "manual";
  attempts: number;
  detail: string | null;
  created_at: string;
}

export interface AnalyticsEventInput {
  path: string;
  referrer: string | null;
  userAgent: string | null;
  /** Anonymous per-browser-session id (random, from a session cookie). */
  sessionId: string;
  /** Signed-in account, or null for anonymous visitors. */
  accountId: string | null;
  utmSource?: string | null;
  ts?: Date;
}

export interface AnalyticsSummary {
  since: string;
  totalVisits: number;
  uniqueSessions: number;
  /** Distinct signed-in accounts that viewed a page. */
  authenticatedUsers: number;
  /** Page views made while signed in. */
  authenticatedVisits: number;
  topReferrers: Array<{ key: string; count: number }>;
  topPaths: Array<{ key: string; count: number }>;
  daily: Array<{ date: string; visits: number; sessions: number }>;
}

export interface StoreOptions {
  /** 32-byte AES key for tokens at rest. Defaults to resolveEncryptionKey(path). */
  encryptionKey?: Buffer;
}

/** Thrown when server-side Claude access is requested for a local-agent account. */
export class LocalAccountError extends Error {
  constructor() {
    super("this account uses the local agent; the server holds no Claude token for it");
    this.name = "LocalAccountError";
  }
}

export interface PingSettings {
  fiveHourReset: boolean;
  usage80: boolean;
  weeklyReset: boolean;
}

export class Store {
  private db: Database.Database;
  private key: Buffer;
  private refreshing = new Map<string, Promise<string>>();

  constructor(path: string, opts: StoreOptions = {}) {
    this.key = opts.encryptionKey ?? resolveEncryptionKey(path);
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
      CREATE TABLE IF NOT EXISTS account_settings (
        account_id TEXT PRIMARY KEY REFERENCES accounts(id),
        data TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE IF NOT EXISTS ping_settings (
        account_id TEXT PRIMARY KEY REFERENCES accounts(id),
        fiveHourReset INTEGER NOT NULL,
        usage80 INTEGER NOT NULL,
        weeklyReset INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS weather_votes (
        account_id TEXT PRIMARY KEY REFERENCES accounts(id),
        tighter INTEGER NOT NULL,
        voted_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS autopilot_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        account_id TEXT NOT NULL REFERENCES accounts(id),
        slot_key TEXT NOT NULL,
        status TEXT NOT NULL,
        detail TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE (account_id, slot_key)
      );
      CREATE INDEX IF NOT EXISTS idx_snapshots_account_time ON usage_snapshots (account_id, fetched_at);
      CREATE TABLE IF NOT EXISTS analytics_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL,
        path TEXT NOT NULL,
        referrer TEXT,
        user_agent TEXT,
        session_id TEXT,
        account_id TEXT,
        authenticated INTEGER NOT NULL DEFAULT 0,
        utm_source TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_analytics_ts ON analytics_events (ts);
    `);
    this.migrateNotificationColumns();
    this.migrateAutopilotColumns();
    this.migrateAccountSource();
    this.migratePlaintextTokens();
  }

  /** v3: local-agent accounts (no Claude tokens on the server) and their ingest key. */
  private migrateAccountSource(): void {
    const cols = (this.db.prepare("PRAGMA table_info(accounts)").all() as { name: string }[]).map((c) => c.name);
    if (!cols.includes("source")) this.db.exec("ALTER TABLE accounts ADD COLUMN source TEXT NOT NULL DEFAULT 'oauth'");
    if (!cols.includes("ingest_key")) this.db.exec("ALTER TABLE accounts ADD COLUMN ingest_key TEXT");
    this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_ingest_key ON accounts (ingest_key) WHERE ingest_key IS NOT NULL");
  }

  /** v2: autopilot runs track retry attempts and last update (failed slots are retried). */
  private migrateAutopilotColumns(): void {
    const cols = (this.db.prepare("PRAGMA table_info(autopilot_runs)").all() as { name: string }[]).map((c) => c.name);
    if (!cols.includes("attempts")) this.db.exec("ALTER TABLE autopilot_runs ADD COLUMN attempts INTEGER NOT NULL DEFAULT 1");
    if (!cols.includes("updated_at")) this.db.exec("ALTER TABLE autopilot_runs ADD COLUMN updated_at TEXT");
  }

  /** v2: notifications gain a dedupe key (alert fires once) and a read marker. */
  private migrateNotificationColumns(): void {
    const cols = (this.db.prepare("PRAGMA table_info(notifications)").all() as { name: string }[]).map((c) => c.name);
    if (!cols.includes("dedupe_key")) this.db.exec("ALTER TABLE notifications ADD COLUMN dedupe_key TEXT");
    if (!cols.includes("read_at")) this.db.exec("ALTER TABLE notifications ADD COLUMN read_at TEXT");
    this.db.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_notifications_dedupe ON notifications (account_id, dedupe_key) WHERE dedupe_key IS NOT NULL"
    );
  }

  /** Encrypt any legacy plaintext token rows in place (one transaction). */
  private migratePlaintextTokens(): void {
    const rows = this.db
      .prepare("SELECT id, access_token, refresh_token FROM accounts")
      .all() as { id: string; access_token: string; refresh_token: string }[];
    const legacy = rows.filter((r) => !isEncrypted(r.access_token) || !isEncrypted(r.refresh_token));
    if (legacy.length === 0) return;
    const upd = this.db.prepare("UPDATE accounts SET access_token = ?, refresh_token = ? WHERE id = ?");
    this.db.transaction(() => {
      for (const r of legacy) {
        upd.run(this.enc(r.access_token), this.enc(r.refresh_token), r.id);
      }
    })();
  }

  private enc(value: string): string {
    return isEncrypted(value) ? value : encryptToken(value, this.key);
  }

  private decryptRow(row: Account | undefined): Account | null {
    if (!row) return null;
    return {
      ...row,
      access_token: decryptToken(row.access_token, this.key),
      refresh_token: decryptToken(row.refresh_token, this.key),
    };
  }

  close(): void {
    this.db.close();
  }

  createAccount(tokens: OAuthTokens, displayName: string | null, orgId: string | null): Account {
    const id = randomBytes(8).toString("hex");
    const apiKey = randomBytes(24).toString("hex");
    const expiresAt =
      typeof tokens.expires_in === "number"
        ? new Date(Date.now() + tokens.expires_in * 1000).toISOString()
        : null;
    this.db
      .prepare(
        `INSERT INTO accounts (id, org_id, display_name, access_token, refresh_token, access_token_expires_at, api_key)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(id, orgId, displayName, this.enc(tokens.access_token), this.enc(tokens.refresh_token), expiresAt, apiKey);
    return this.getAccount(id)!;
  }

  /**
   * An account whose usage is pushed by the user's own machine. It holds no
   * Claude credentials (the token columns store an encrypted empty string).
   */
  createLocalAccount(displayName: string | null): Account {
    const id = randomBytes(8).toString("hex");
    this.db
      .prepare(
        `INSERT INTO accounts (id, org_id, display_name, access_token, refresh_token, access_token_expires_at, api_key, source, ingest_key)
         VALUES (?, NULL, ?, ?, ?, NULL, ?, 'local', ?)`
      )
      .run(id, displayName, this.enc(""), this.enc(""), randomBytes(24).toString("hex"), `lik_${randomBytes(24).toString("hex")}`);
    return this.getAccount(id)!;
  }

  getAccountByIngestKey(ingestKey: string): Account | null {
    if (!ingestKey) return null;
    return this.decryptRow(
      this.db.prepare("SELECT * FROM accounts WHERE ingest_key = ? AND source = 'local'").get(ingestKey) as Account | undefined
    );
  }

  rotateIngestKey(accountId: string): string {
    const key = `lik_${randomBytes(24).toString("hex")}`;
    this.db.prepare("UPDATE accounts SET ingest_key = ? WHERE id = ? AND source = 'local'").run(key, accountId);
    return key;
  }

  getAccount(id: string): Account | null {
    return this.decryptRow(this.db.prepare("SELECT * FROM accounts WHERE id = ?").get(id) as Account | undefined);
  }

  getAccountByKey(apiKey: string): Account | null {
    return this.decryptRow(this.db.prepare("SELECT * FROM accounts WHERE api_key = ?").get(apiKey) as Account | undefined);
  }

  /** Ids only: lets background jobs load (and decrypt) one account at a time, isolating failures. */
  listAccountIds(source?: AccountSource): string[] {
    const rows = source
      ? this.db.prepare("SELECT id FROM accounts WHERE source = ? ORDER BY created_at").all(source)
      : this.db.prepare("SELECT id FROM accounts ORDER BY created_at").all();
    return (rows as { id: string }[]).map((r) => r.id);
  }

  listAccounts(): Account[] {
    return (this.db.prepare("SELECT * FROM accounts ORDER BY created_at").all() as Account[]).map((r) => this.decryptRow(r)!);
  }

  /** Atomically swap in a rotated token pair (never lose the new refresh_token). */
  private swapTokens(id: string, tokens: OAuthTokens): void {
    const txn = this.db.transaction((accountId: string, t: OAuthTokens) => {
      const expiresAt =
        typeof t.expires_in === "number"
          ? new Date(Date.now() + t.expires_in * 1000).toISOString()
          : null;
      this.db
        .prepare(
          `UPDATE accounts SET access_token = ?, refresh_token = ?, access_token_expires_at = ? WHERE id = ?`
        )
        .run(this.enc(t.access_token), this.enc(t.refresh_token), expiresAt, accountId);
    });
    txn(id, tokens);
  }

  /**
   * Return a valid access token for the account, refreshing (and persisting
   * the rotated refresh token atomically) when expired or close to expiry.
   */
  async getValidAccessToken(account: Account, fetchImpl?: typeof fetch): Promise<string> {
    // Re-read: a concurrent refresh may already have rotated this account's tokens.
    account = this.getAccount(account.id) ?? account;
    if (account.source === "local") throw new LocalAccountError();
    const expired =
      account.access_token_expires_at !== null &&
      new Date(account.access_token_expires_at).getTime() - Date.now() < 60_000;
    if (!expired) return account.access_token;
    return this.forceRefreshToken(account, fetchImpl);
  }

  /**
   * Unconditionally refresh (the API rejected our stored access token — e.g. a
   * 401 on a token the expiry clock still considers valid). Persists the
   * rotated pair atomically and returns the new access token.
   */
  async forceRefreshToken(account: Account, fetchImpl?: typeof fetch): Promise<string> {
    if (account.source === "local") throw new LocalAccountError();
    // Single-flight per account: refresh tokens are single-use, so two
    // concurrent refreshes would make the loser fail with invalid_grant.
    const inflight = this.refreshing.get(account.id);
    if (inflight) return inflight;
    const p = (async () => {
      const latest = this.getAccount(account.id) ?? account;
      const tokens = await refreshTokens({ refresh_token: latest.refresh_token, fetchImpl });
      this.swapTokens(account.id, tokens);
      return tokens.access_token;
    })();
    this.refreshing.set(account.id, p);
    try {
      return await p;
    } finally {
      this.refreshing.delete(account.id);
    }
  }

  saveSnapshot(accountId: string, snapshot: UsageSnapshot): void {
    this.db
      .prepare("INSERT OR REPLACE INTO usage_snapshots (account_id, fetched_at, data) VALUES (?, ?, ?)")
      .run(accountId, snapshot.fetchedAt, JSON.stringify(snapshot));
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
    // Keep the v2 settings document in step with the legacy column.
    const settings = this.getSettings(accountId);
    settings.autopilot = hour === null
      ? { ...settings.autopilot, mode: "off" }
      : { ...settings.autopilot, mode: "fixed", fixedHour: hour };
    this.saveSettings(accountId, settings);
  }

  // ---- settings ----

  getSettings(accountId: string): Settings {
    const row = this.db.prepare("SELECT data FROM account_settings WHERE account_id = ?").get(accountId) as
      | { data: string }
      | undefined;
    if (row) {
      try {
        return withDefaults(JSON.parse(row.data));
      } catch {
        return structuredClone(DEFAULT_SETTINGS);
      }
    }
    // Accounts from before settings existed: carry over the legacy fixed schedule.
    const legacy = this.db.prepare("SELECT window_schedule_hour FROM accounts WHERE id = ?").get(accountId) as
      | { window_schedule_hour: number | null }
      | undefined;
    const s = structuredClone(DEFAULT_SETTINGS);
    if (legacy?.window_schedule_hour !== null && legacy?.window_schedule_hour !== undefined) {
      s.autopilot.mode = "fixed";
      s.autopilot.fixedHour = legacy.window_schedule_hour;
    }
    return s;
  }

  saveSettings(accountId: string, settings: Settings): void {
    this.db
      .prepare(
        `INSERT INTO account_settings (account_id, data, updated_at) VALUES (?, ?, datetime('now'))
         ON CONFLICT(account_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`
      )
      .run(accountId, JSON.stringify(settings));
    const legacyHour = settings.autopilot.mode === "fixed" ? settings.autopilot.fixedHour : null;
    this.db.prepare("UPDATE accounts SET window_schedule_hour = ? WHERE id = ?").run(legacyHour, accountId);
  }

  getPingSettings(accountId: string): PingSettings {
    const row = this.db.prepare("SELECT * FROM ping_settings WHERE account_id = ?").get(accountId) as
      Record<keyof PingSettings, number> | undefined;
    return {
      fiveHourReset: Boolean(row?.fiveHourReset),
      usage80: Boolean(row?.usage80),
      weeklyReset: Boolean(row?.weeklyReset),
    };
  }

  savePingSettings(accountId: string, settings: PingSettings): void {
    this.db.prepare("INSERT OR REPLACE INTO ping_settings VALUES (?, ?, ?, ?)")
      .run(accountId, Number(settings.fiveHourReset), Number(settings.usage80), Number(settings.weeklyReset));
  }

  voteWeather(accountId: string, tighter: boolean, now: Date): void {
    this.db.prepare("INSERT OR REPLACE INTO weather_votes VALUES (?, ?, ?)")
      .run(accountId, Number(tighter), now.toISOString());
  }

  getWeather(accountId: string, now: Date) {
    const cutoff = new Date(now.getTime() - 7 * 86_400_000).toISOString();
    const row = this.db.prepare(`
      SELECT COUNT(*) AS total, COALESCE(SUM(tighter), 0) AS tighter,
        MAX(CASE WHEN account_id = ? THEN tighter END) AS vote
      FROM weather_votes WHERE voted_at >= ?
    `).get(accountId, cutoff) as { total: number; tighter: number; vote: number | null };
    return { total: row.total, tighter: row.tighter, vote: row.vote === null ? null : Boolean(row.vote) };
  }

  // ---- history ----

  snapshotsSince(accountId: string, sinceIso: string): Array<{ fetchedAt: string; snapshot: UsageSnapshot }> {
    const rows = this.db
      .prepare("SELECT fetched_at, data FROM usage_snapshots WHERE account_id = ? AND fetched_at >= ? ORDER BY fetched_at")
      .all(accountId, sinceIso) as { fetched_at: string; data: string }[];
    return rows.map((r) => ({ fetchedAt: r.fetched_at, snapshot: JSON.parse(r.data) as UsageSnapshot }));
  }

  /** Delete snapshots older than `beforeIso`; returns the number removed. */
  pruneSnapshots(accountId: string, beforeIso: string): number {
    return this.db.prepare("DELETE FROM usage_snapshots WHERE account_id = ? AND fetched_at < ?").run(accountId, beforeIso)
      .changes;
  }

  /** Retention for everything time-stamped: snapshots, alerts and the autopilot log. */
  pruneOlderThan(accountId: string, beforeIso: string): number {
    const sqlTime = beforeIso.replace("T", " ").slice(0, 19);
    return (
      this.pruneSnapshots(accountId, beforeIso) +
      this.db.prepare("DELETE FROM notifications WHERE account_id = ? AND created_at < ?").run(accountId, sqlTime).changes +
      this.db.prepare("DELETE FROM autopilot_runs WHERE account_id = ? AND created_at < ?").run(accountId, sqlTime).changes
    );
  }

  // ---- notifications (v2) ----

  /** Insert an alert unless one with the same dedupe key exists. Returns true when inserted. */
  addNotificationOnce(accountId: string, kind: string, message: string, dedupeKey: string): boolean {
    const res = this.db
      .prepare("INSERT OR IGNORE INTO notifications (account_id, kind, message, dedupe_key) VALUES (?, ?, ?, ?)")
      .run(accountId, kind, message, dedupeKey);
    return res.changes > 0;
  }

  listNotifications(accountId: string, limit = 50): NotificationRow[] {
    return this.db
      .prepare("SELECT * FROM notifications WHERE account_id = ? ORDER BY created_at DESC, id DESC LIMIT ?")
      .all(accountId, limit) as NotificationRow[];
  }

  unreadCount(accountId: string): number {
    return (
      this.db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE account_id = ? AND read_at IS NULL").get(accountId) as {
        n: number;
      }
    ).n;
  }

  markNotificationsRead(accountId: string): void {
    this.db
      .prepare("UPDATE notifications SET read_at = datetime('now') WHERE account_id = ? AND read_at IS NULL")
      .run(accountId);
  }

  // ---- autopilot run log ----

  /** Record a slot outcome once per slot key. Returns false if the slot was already handled. */
  recordAutopilotRun(accountId: string, slotKey: string, status: AutopilotRunRow["status"], detail: string | null): boolean {
    return (
      this.db
        .prepare("INSERT OR IGNORE INTO autopilot_runs (account_id, slot_key, status, detail) VALUES (?, ?, ?, ?)")
        .run(accountId, slotKey, status, detail).changes > 0
    );
  }

  updateAutopilotRun(accountId: string, slotKey: string, status: AutopilotRunRow["status"], detail: string | null): void {
    this.db
      .prepare("UPDATE autopilot_runs SET status = ?, detail = ?, updated_at = datetime('now') WHERE account_id = ? AND slot_key = ?")
      .run(status, detail, accountId, slotKey);
  }

  /**
   * Claim a planned slot before acting on it. Succeeds for a new slot, for a
   * failed one (up to MAX attempts, at least 2 minutes apart) and for a claim
   * left stale by a crash (older than 5 minutes). Atomic, so one tick wins.
   */
  claimAutopilotSlot(accountId: string, slotKey: string): boolean {
    return this.db.transaction(() => {
      const row = this.db
        .prepare(
          `SELECT status, attempts,
             COALESCE(updated_at, created_at) < datetime('now', '-2 minutes') AS retryable_age,
             COALESCE(updated_at, created_at) < datetime('now', '-5 minutes') AS stale
           FROM autopilot_runs WHERE account_id = ? AND slot_key = ?`
        )
        .get(accountId, slotKey) as { status: string; attempts: number; retryable_age: number; stale: number } | undefined;
      if (!row) {
        this.db
          .prepare(
            "INSERT INTO autopilot_runs (account_id, slot_key, status, detail, attempts, updated_at) VALUES (?, ?, 'claimed', NULL, 1, datetime('now'))"
          )
          .run(accountId, slotKey);
        return true;
      }
      const retry =
        (row.status === "failed" && row.attempts < Store.MAX_SLOT_ATTEMPTS && row.retryable_age === 1) ||
        (row.status === "claimed" && row.stale === 1);
      if (!retry) return false;
      this.db
        .prepare(
          "UPDATE autopilot_runs SET status = 'claimed', attempts = attempts + 1, updated_at = datetime('now') WHERE account_id = ? AND slot_key = ?"
        )
        .run(accountId, slotKey);
      return true;
    })();
  }

  static MAX_SLOT_ATTEMPTS = 3;

  /** Slot keys that are settled (done, skipped, in progress, or out of retries) since `sinceIso`. */
  autopilotSlotKeys(accountId: string, sinceIso: string): Set<string> {
    const rows = this.db
      .prepare(
        `SELECT slot_key FROM autopilot_runs WHERE account_id = ? AND created_at >= ?
           AND NOT (status = 'failed' AND attempts < ? AND COALESCE(updated_at, created_at) < datetime('now', '-2 minutes'))
           AND NOT (status = 'claimed' AND COALESCE(updated_at, created_at) < datetime('now', '-5 minutes'))`
      )
      .all(accountId, sinceIso.replace("T", " ").slice(0, 19), Store.MAX_SLOT_ATTEMPTS) as { slot_key: string }[];
    return new Set(rows.map((r) => r.slot_key));
  }

  listAutopilotRuns(accountId: string, limit = 20): AutopilotRunRow[] {
    return this.db
      .prepare("SELECT * FROM autopilot_runs WHERE account_id = ? ORDER BY created_at DESC, id DESC LIMIT ?")
      .all(accountId, limit) as AutopilotRunRow[];
  }

  // ---- account lifecycle ----

  rotateApiKey(accountId: string): string {
    const apiKey = randomBytes(24).toString("hex");
    this.db.prepare("UPDATE accounts SET api_key = ? WHERE id = ?").run(apiKey, accountId);
    return apiKey;
  }

  /** Permanently delete an account and everything stored for it. */
  deleteAccount(accountId: string): void {
    this.db.transaction(() => {
      for (const table of ["usage_snapshots", "notifications", "account_settings", "autopilot_runs", "ping_settings", "weather_votes"]) {
        this.db.prepare(`DELETE FROM ${table} WHERE account_id = ?`).run(accountId);
      }
      // Page views stay (they are site traffic), but no longer point at the deleted account.
      this.db.prepare("UPDATE analytics_events SET account_id = NULL WHERE account_id = ?").run(accountId);
      this.db.prepare("DELETE FROM accounts WHERE id = ?").run(accountId);
    })();
  }

  // ---- site analytics (page views) ----

  recordAnalyticsEvent(e: AnalyticsEventInput): void {
    this.db
      .prepare(
        `INSERT INTO analytics_events (ts, path, referrer, user_agent, session_id, account_id, authenticated, utm_source)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        (e.ts ?? new Date()).toISOString(),
        e.path.slice(0, 300),
        e.referrer ? e.referrer.slice(0, 500) : null,
        e.userAgent ? e.userAgent.slice(0, 400) : null,
        e.sessionId,
        e.accountId,
        e.accountId ? 1 : 0,
        e.utmSource ? e.utmSource.slice(0, 100) : null
      );
  }

  /** Delete page views older than `beforeIso`. Returns rows removed. */
  pruneAnalytics(beforeIso: string): number {
    return this.db.prepare("DELETE FROM analytics_events WHERE ts < ?").run(beforeIso).changes;
  }

  /**
   * Aggregate page views since `sinceIso`. Referrers are grouped by host;
   * `ownHost` (this site) counts as internal navigation and is left out.
   */
  analyticsSummary(sinceIso: string, ownHost: string | null = null, top = 10): AnalyticsSummary {
    const totals = this.db
      .prepare(
        `SELECT COUNT(*) AS visits, COUNT(DISTINCT session_id) AS sessions,
                COUNT(DISTINCT account_id) AS users, COALESCE(SUM(authenticated), 0) AS authed
         FROM analytics_events WHERE ts >= ?`
      )
      .get(sinceIso) as { visits: number; sessions: number; users: number; authed: number };
    const topPaths = this.db
      .prepare(
        `SELECT path AS key, COUNT(*) AS count FROM analytics_events WHERE ts >= ?
         GROUP BY path ORDER BY count DESC, path LIMIT ?`
      )
      .all(sinceIso, top) as Array<{ key: string; count: number }>;
    const refRows = this.db
      .prepare(`SELECT referrer, utm_source FROM analytics_events WHERE ts >= ?`)
      .all(sinceIso) as Array<{ referrer: string | null; utm_source: string | null }>;
    const refCounts = new Map<string, number>();
    for (const r of refRows) {
      let host: string | null = null;
      if (r.referrer) {
        try {
          host = new URL(r.referrer).host.replace(/^www\./, "");
        } catch {
          host = null;
        }
      }
      if (host && ownHost && host === ownHost.replace(/^www\./, "")) continue; // internal navigation
      const key = host ?? (r.utm_source ? `utm:${r.utm_source}` : "(direct)");
      refCounts.set(key, (refCounts.get(key) ?? 0) + 1);
    }
    const topReferrers = [...refCounts]
      .map(([key, count]) => ({ key, count }))
      .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key))
      .slice(0, top);
    const daily = this.db
      .prepare(
        `SELECT substr(ts, 1, 10) AS date, COUNT(*) AS visits, COUNT(DISTINCT session_id) AS sessions
         FROM analytics_events WHERE ts >= ? GROUP BY date ORDER BY date`
      )
      .all(sinceIso) as Array<{ date: string; visits: number; sessions: number }>;
    return {
      since: sinceIso,
      totalVisits: totals.visits,
      uniqueSessions: totals.sessions,
      authenticatedUsers: totals.users,
      authenticatedVisits: totals.authed,
      topReferrers,
      topPaths,
      daily,
    };
  }

  getAccounts(ids: string[]): Account[] {
    return ids.map((id) => this.getAccount(id)).filter((a): a is Account => a !== null);
  }

  /** Account whose window ping should fire at `now` (checked once per minute). */
  dueWindowPing(now: Date): Account | null {
    const hour = now.getHours();
    const today = now.toISOString().slice(0, 10);
    const acct = this.db
      .prepare(
        "SELECT * FROM accounts WHERE source = 'oauth' AND window_schedule_hour = ? AND (window_fired_for IS NULL OR window_fired_for != ?)"
      )
      .get(hour, today) as Account | undefined;
    return this.decryptRow(acct);
  }

  markWindowFired(accountId: string, date: string): void {
    this.db.prepare("UPDATE accounts SET window_fired_for = ? WHERE id = ?").run(date, accountId);
  }
}
