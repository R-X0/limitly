/**
 * PostgreSQL storage (pg, connection pool). Refresh tokens are single-use and
 * rotate, so token swaps replace both tokens in one atomic UPDATE.
 *
 * Connection: DATABASE_URL env var (e.g. postgres://user:pass@host:5432/db).
 * The schema is created/migrated on startup (see init(), awaited lazily by
 * every method via this.ready).
 *
 * Timestamps are stored as ISO-8601 TEXT produced by the app, keeping the
 * previous SQLite behavior (string comparisons like created_at > sinceIso
 * stay valid).
 */
import { Pool, type PoolClient } from "pg";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { refreshTokens } from "./oauth";
import type { OAuthTokens, RawUsage, UsageSnapshot } from "./types";
import { parseUsage } from "./usage";
import { decryptToken, encryptToken, isEncrypted, resolveEncryptionKey } from "./tokenCrypto";
import { DEFAULT_SETTINGS, withDefaults } from "./settings";
import type { Settings } from "./settings";
import type { DrainEvent, DrainKind, DrainScope } from "./drain";

/** Anthropic OAuth access tokens live ~8h. Assumed when a token response omits expires_in. */
const DEFAULT_EXPIRES_IN_S = 28_800;
/** Refresh this long before expiry, so a poll that starts just before it cannot 401 mid-flight. */
const REFRESH_MARGIN_MS = 5 * 60_000;
/** Snapshot history kept for accounts that never saved their own retention setting. */
const DEFAULT_SNAPSHOT_RETENTION_MS = 35 * 86_400_000;

/** Never NULL: an unknown expiry would mean the token only heals after a 401. */
function expiryIso(tokens: OAuthTokens): string {
  const seconds = typeof tokens.expires_in === "number" ? tokens.expires_in : DEFAULT_EXPIRES_IN_S;
  return new Date(Date.now() + seconds * 1000).toISOString();
}

/** accounts.source for a server-polled account: where it came from, or plain "oauth". */
function attributionSource(source: string | null | undefined): AccountSource {
  // "local" is an account type, so a utm_source of that name must not turn an OAuth account into one.
  return source && source !== "local" ? source.slice(0, 100) : "oauth";
}

/** A team workspace (trial, then paid per seat). */
export interface Workspace {
  id: string;
  name: string;
  admin_email: string | null;
  /** "wk_..." key that opens this workspace's team dashboard. */
  admin_key: string;
  trial_ends_at: string;
  /** trialing | active | past_due */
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
  window_schedule_hour: number | null; // local hour (0-23) to fire the window-start ping
  window_fired_for: string | null; // date the ping last fired for
  created_at: string;
  /**
   * "oauth": the server holds the user's Claude tokens and polls usage.
   * "local": no Claude credentials on the server; the user's own machine
   * pushes rate-limit percentages with `ingest_key`.
   * Any other value is an OAuth account whose sign-up source is known
   * (utm_source / referrer host, e.g. "reddit"). Only "local" is special:
   * test for it, never for "oauth".
   */
  source: AccountSource;
  /** Write-only key the local agent uses to push usage (local accounts only). */
  ingest_key: string | null;
  /** Email of the Limitly user this account belongs to (null for accounts connected before sign-in existed). */
  user_email: string | null;
  /** Read-only public share link token (null until first shared). */
  share_token: string | null;
  /** Team workspace this seat belongs to (null = personal). */
  workspace_id: string | null;
}

/** A Limitly sign-in (email + password). */
export interface UserRow {
  id: string;
  email: string;
  password_hash: string;
  created_at: string;
}

/** Login sessions last 30 days. */
export const USER_SESSION_TTL_MS = 30 * 86_400_000;

const sha256 = (v: string) => createHash("sha256").update(v).digest("hex");

export type AccountSource = "oauth" | "local" | (string & {});

export interface SnapshotRow {
  account_id: string;
  fetched_at: string;
  data: string; // JSON UsageSnapshot
}

export interface DrainEventRow {
  id: number;
  account_id: string;
  detected_at: string;
  kind: DrainKind;
  scope: DrainScope;
  from_pct: number;
  to_pct: number;
  minutes: number | null;
  note: string;
  created_at: string;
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
  sessionId: string | null;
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
  funnel: Array<{ key: string; count: number }>;
  daily: Array<{ date: string; visits: number; sessions: number }>;
  /** Set when the summary was requested as a number of days. */
  days?: number;
  /** Sessions with page views on more than one day. */
  returningSessions: number;
  /** Connect funnel per traffic source (utm_source, else referrer host). */
  bySource: Array<{ source: string; visits: number; connect_clicks: number; oauth_completes: number }>;
  rescue: { requests: number; rescued: number; succeeded: number; refusals: number };
}

export interface StoreOptions {
  /** 32-byte AES key for tokens at rest. Defaults to resolveEncryptionKey(path). */
  encryptionKey?: Buffer;
  /** PostgreSQL connection string. Defaults to process.env.DATABASE_URL. */
  connectionString?: string;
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
  private pool: Pool;
  private key: Buffer;
  private ready: Promise<void>;
  private refreshing = new Map<string, Promise<string>>();

  constructor(path: string, opts: StoreOptions = {}) {
    this.key = opts.encryptionKey ?? resolveEncryptionKey(path);
    this.pool = new Pool({
      connectionString: opts.connectionString ?? process.env.DATABASE_URL,
      max: 10,
    });
    this.ready = this.init();
  }

  /**
   * Create tables and indexes if they do not exist and migrate legacy
   * plaintext token rows. Runs once per Store, on startup.
   */
  private async init(): Promise<void> {
    await this.pool.query(`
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
        created_at TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'oauth',
        ingest_key TEXT
      );
      CREATE TABLE IF NOT EXISTS usage_snapshots (
        account_id TEXT NOT NULL REFERENCES accounts(id),
        fetched_at TEXT NOT NULL,
        data TEXT NOT NULL,
        PRIMARY KEY (account_id, fetched_at)
      );
      CREATE TABLE IF NOT EXISTS notifications (
        id SERIAL PRIMARY KEY,
        account_id TEXT NOT NULL REFERENCES accounts(id),
        kind TEXT NOT NULL,
        message TEXT NOT NULL,
        created_at TEXT NOT NULL,
        dedupe_key TEXT,
        read_at TEXT
      );
      CREATE TABLE IF NOT EXISTS account_settings (
        account_id TEXT PRIMARY KEY REFERENCES accounts(id),
        data TEXT NOT NULL,
        updated_at TEXT NOT NULL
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
        id SERIAL PRIMARY KEY,
        account_id TEXT NOT NULL REFERENCES accounts(id),
        slot_key TEXT NOT NULL,
        status TEXT NOT NULL,
        detail TEXT,
        created_at TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT,
        UNIQUE (account_id, slot_key)
      );
      CREATE INDEX IF NOT EXISTS idx_snapshots_account_time ON usage_snapshots (account_id, fetched_at);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_ingest_key ON accounts (ingest_key) WHERE ingest_key IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_notifications_dedupe ON notifications (account_id, dedupe_key) WHERE dedupe_key IS NOT NULL;
      CREATE TABLE IF NOT EXISTS analytics_events (
        id SERIAL PRIMARY KEY,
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
      CREATE TABLE IF NOT EXISTS drain_events (
        id SERIAL PRIMARY KEY,
        account_id TEXT NOT NULL REFERENCES accounts(id),
        detected_at TEXT NOT NULL,
        kind TEXT NOT NULL,
        scope TEXT NOT NULL DEFAULT '5h',
        from_pct DOUBLE PRECISION NOT NULL,
        to_pct DOUBLE PRECISION NOT NULL,
        minutes INTEGER,
        note TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE (account_id, kind, scope, detected_at)
      );
      CREATE INDEX IF NOT EXISTS idx_drain_account_time ON drain_events (account_id, detected_at);
      CREATE TABLE IF NOT EXISTS users (
        id UUID PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS user_sessions (
        token_hash TEXT PRIMARY KEY,
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_user_sessions_user ON user_sessions (user_id);
      ALTER TABLE accounts ADD COLUMN IF NOT EXISTS user_email TEXT;
      CREATE INDEX IF NOT EXISTS idx_accounts_user_email ON accounts (user_email) WHERE user_email IS NOT NULL;
      ALTER TABLE accounts ADD COLUMN IF NOT EXISTS org_name TEXT;
      ALTER TABLE accounts ADD COLUMN IF NOT EXISTS share_token TEXT;
      ALTER TABLE accounts ADD COLUMN IF NOT EXISTS workspace_id TEXT;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_share_token ON accounts (share_token) WHERE share_token IS NOT NULL;
      CREATE TABLE IF NOT EXISTS rescue_events (
        id SERIAL PRIMARY KEY,
        account_id TEXT NOT NULL,
        ts TEXT NOT NULL,
        model_requested TEXT NOT NULL,
        model_served TEXT NOT NULL,
        attempts INTEGER NOT NULL,
        rescued INTEGER NOT NULL,
        ok INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_rescue_ts ON rescue_events (ts);
      CREATE TABLE IF NOT EXISTS workspaces (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        admin_email TEXT,
        admin_key TEXT NOT NULL UNIQUE,
        trial_ends_at TEXT NOT NULL,
        plan TEXT NOT NULL DEFAULT 'trialing',
        created_at TEXT NOT NULL
      );
    `);
    await this.migratePlaintextTokens();
  }

  /** Encrypt any legacy plaintext token rows in place (one transaction). */
  private async migratePlaintextTokens(): Promise<void> {
    const res = await this.pool.query<{ id: string; access_token: string; refresh_token: string }>(
      "SELECT id, access_token, refresh_token FROM accounts"
    );
    const legacy = res.rows.filter((r: { id: string; access_token: string; refresh_token: string }) =>
      !isEncrypted(r.access_token) || !isEncrypted(r.refresh_token)
    );
    if (legacy.length === 0) return;
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      for (const r of legacy) {
        await client.query("UPDATE accounts SET access_token = $1, refresh_token = $2 WHERE id = $3", [
          this.enc(r.access_token),
          this.enc(r.refresh_token),
          r.id,
        ]);
      }
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  private enc(value: string): string {
    return isEncrypted(value) ? value : encryptToken(value, this.key);
  }

  /** Await startup migration, then run a pooled query. */
  private async q<T = Record<string, any>>(sql: string, params: unknown[] = []): Promise<T[]> {
    await this.ready;
    const res = (await this.pool.query(sql, params as never[])) as unknown as { rows: T[] };
    return res.rows;
  }

  /** Run `fn` inside a transaction on one pooled client. */
  private async tx<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    await this.ready;
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      try {
        const out = await fn(client);
        await client.query("COMMIT");
        return out;
      } catch (err) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw err;
      }
    } finally {
      client.release();
    }
  }

  private decryptRow(row: Account | undefined): Account | null {
    if (!row) return null;
    return {
      ...row,
      access_token: decryptToken(row.access_token, this.key),
      refresh_token: decryptToken(row.refresh_token, this.key),
    };
  }

  async close(): Promise<void> {
    await this.ready.catch(() => undefined);
    await this.pool.end();
  }

  async createAccount(tokens: OAuthTokens, displayName: string | null, orgId: string | null, source: string | null = null): Promise<Account> {
    const id = randomBytes(8).toString("hex");
    const apiKey = randomBytes(24).toString("hex");
    await this.q(
      `INSERT INTO accounts (id, org_id, display_name, access_token, refresh_token, access_token_expires_at, api_key, created_at, source)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [id, orgId, displayName, this.enc(tokens.access_token), this.enc(tokens.refresh_token), expiryIso(tokens), apiKey, new Date().toISOString(), attributionSource(source)]
    );
    return (await this.getAccount(id))!;
  }

  /**
   * An account whose usage is pushed by the user's own machine. It holds no
   * Claude credentials (the token columns store an encrypted empty string).
   */
  async createLocalAccount(displayName: string | null): Promise<Account> {
    const id = randomBytes(8).toString("hex");
    await this.q(
      `INSERT INTO accounts (id, org_id, display_name, access_token, refresh_token, access_token_expires_at, api_key, created_at, source, ingest_key)
       VALUES ($1, NULL, $2, $3, $4, NULL, $5, $6, 'local', $7)`,
      [id, displayName, this.enc(""), this.enc(""), randomBytes(24).toString("hex"), new Date().toISOString(), `lik_${randomBytes(24).toString("hex")}`]
    );
    return (await this.getAccount(id))!;
  }

  async getAccountByIngestKey(ingestKey: string): Promise<Account | null> {
    if (!ingestKey) return null;
    return this.decryptRow(
      (await this.q<Account>("SELECT * FROM accounts WHERE ingest_key = $1 AND source = 'local'", [ingestKey]))[0]
    );
  }

  async rotateIngestKey(accountId: string): Promise<string> {
    const key = `lik_${randomBytes(24).toString("hex")}`;
    await this.q("UPDATE accounts SET ingest_key = $1 WHERE id = $2 AND source = 'local'", [key, accountId]);
    return key;
  }

  async getAccount(id: string): Promise<Account | null> {
    return this.decryptRow((await this.q<Account>("SELECT * FROM accounts WHERE id = $1", [id]))[0]);
  }

  async getAccountByKey(apiKey: string): Promise<Account | null> {
    return this.decryptRow((await this.q<Account>("SELECT * FROM accounts WHERE api_key = $1", [apiKey]))[0]);
  }

  /** Ids only: lets background jobs load (and decrypt) one account at a time, isolating failures. */
  async listAccountIds(source?: AccountSource): Promise<string[]> {
    // "oauth" means every server-polled account, including those tagged with a sign-up source.
    const rows = source
      ? await this.q<{ id: string }>(
          source === "oauth"
            ? "SELECT id FROM accounts WHERE source <> 'local' ORDER BY created_at"
            : "SELECT id FROM accounts WHERE source = $1 ORDER BY created_at",
          source === "oauth" ? [] : [source]
        )
      : await this.q<{ id: string }>("SELECT id FROM accounts ORDER BY created_at");
    return rows.map((r) => r.id);
  }

  async listAccounts(): Promise<Account[]> {
    const rows = await this.q<Account>("SELECT * FROM accounts ORDER BY created_at");
    return rows.map((r) => this.decryptRow(r)!);
  }

  /** Swap in a rotated token pair (one UPDATE: never lose the new refresh_token). */
  private async swapTokens(id: string, tokens: OAuthTokens): Promise<void> {
    await this.q("UPDATE accounts SET access_token = $1, refresh_token = $2, access_token_expires_at = $3 WHERE id = $4", [
      this.enc(tokens.access_token),
      this.enc(tokens.refresh_token),
      expiryIso(tokens),
      id,
    ]);
  }

  /**
   * Return a valid access token for the account, refreshing (and persisting
   * the rotated refresh token atomically) when expired or close to expiry.
   */
  async getValidAccessToken(account: Account, fetchImpl?: typeof fetch): Promise<string> {
    // Re-read: a concurrent refresh may already have rotated this account's tokens.
    account = (await this.getAccount(account.id)) ?? account;
    if (account.source === "local") throw new LocalAccountError();
    // Unknown expiry (legacy rows) counts as expired.
    const expired =
      account.access_token_expires_at === null ||
      new Date(account.access_token_expires_at).getTime() - Date.now() < REFRESH_MARGIN_MS;
    if (!expired) return account.access_token;
    return this.forceRefreshToken(account, fetchImpl);
  }

  /**
   * Unconditionally refresh (the API rejected our stored access token — e.g. a
   * 401 on a token the expiry clock still considers valid). Persists the
   * rotated pair atomically and returns the new access token.
   */
  async forceRefreshToken(account: Account, fetchImpl?: typeof fetch, expiresIn?: number): Promise<string> {
    if (account.source === "local") throw new LocalAccountError();
    // Single-flight per account: refresh tokens are single-use, so two
    // concurrent refreshes would make the loser fail with invalid_grant.
    const inflight = this.refreshing.get(account.id);
    if (inflight) return inflight;
    const p = (async () => {
      const latest = (await this.getAccount(account.id)) ?? account;
      const tokens = await refreshTokens({ refresh_token: latest.refresh_token, fetchImpl, ...(expiresIn ? { expires_in: expiresIn } : {}) });
      await this.swapTokens(account.id, tokens);
      return tokens.access_token;
    })();
    this.refreshing.set(account.id, p);
    try {
      return await p;
    } finally {
      this.refreshing.delete(account.id);
    }
  }

  async saveSnapshot(accountId: string, snapshot: UsageSnapshot): Promise<void> {
    await this.q(
      `INSERT INTO usage_snapshots (account_id, fetched_at, data) VALUES ($1, $2, $3)
       ON CONFLICT (account_id, fetched_at) DO UPDATE SET data = excluded.data`,
      [accountId, snapshot.fetchedAt, JSON.stringify(snapshot)]
    );
    // Default retention, measured from this reading. Accounts with saved settings
    // chose their own (up to "keep forever"); the retention job applies that.
    const cutoff = new Date(Date.parse(snapshot.fetchedAt) - DEFAULT_SNAPSHOT_RETENTION_MS).toISOString();
    await this.q(
      `DELETE FROM usage_snapshots WHERE account_id = $1 AND fetched_at < $2
         AND NOT EXISTS (SELECT 1 FROM account_settings WHERE account_id = $1)`,
      [accountId, cutoff]
    );
  }

  async latestSnapshot(accountId: string): Promise<UsageSnapshot | null> {
    const rows = await this.q<{ data: string }>(
      "SELECT data FROM usage_snapshots WHERE account_id = $1 ORDER BY fetched_at DESC LIMIT 1",
      [accountId]
    );
    return rows[0] ? (JSON.parse(rows[0].data) as UsageSnapshot) : null;
  }

  async saveRaw(accountId: string, raw: RawUsage, now: Date = new Date()): Promise<UsageSnapshot> {
    const snapshot = parseUsage(raw, now);
    await this.saveSnapshot(accountId, snapshot);
    return snapshot;
  }

  async addNotification(accountId: string, kind: string, message: string): Promise<void> {
    await this.q("INSERT INTO notifications (account_id, kind, message, created_at) VALUES ($1, $2, $3, $4)", [
      accountId,
      kind,
      message,
      new Date().toISOString(),
    ]);
  }

  async notificationsSince(accountId: string, sinceIso: string): Promise<NotificationRow[]> {
    return this.q<NotificationRow>(
      "SELECT * FROM notifications WHERE account_id = $1 AND created_at > $2 ORDER BY created_at DESC LIMIT 50",
      [accountId, sinceIso]
    );
  }

  async setWindowSchedule(accountId: string, hour: number | null): Promise<void> {
    await this.q("UPDATE accounts SET window_schedule_hour = $1, window_fired_for = NULL WHERE id = $2", [
      hour,
      accountId,
    ]);
    // Keep the v2 settings document in step with the legacy column.
    const settings = await this.getSettings(accountId);
    settings.autopilot = hour === null
      ? { ...settings.autopilot, mode: "off" }
      : { ...settings.autopilot, mode: "fixed", fixedHour: hour };
    await this.saveSettings(accountId, settings);
  }

  // ---- settings ----

  async getSettings(accountId: string): Promise<Settings> {
    const rows = await this.q<{ data: string }>("SELECT data FROM account_settings WHERE account_id = $1", [accountId]);
    if (rows[0]) {
      try {
        return withDefaults(JSON.parse(rows[0].data));
      } catch {
        return structuredClone(DEFAULT_SETTINGS);
      }
    }
    // Accounts from before settings existed: carry over the legacy fixed schedule.
    const legacy = (
      await this.q<{ window_schedule_hour: number | null }>("SELECT window_schedule_hour FROM accounts WHERE id = $1", [
        accountId,
      ])
    )[0];
    const s = structuredClone(DEFAULT_SETTINGS);
    if (legacy?.window_schedule_hour !== null && legacy?.window_schedule_hour !== undefined) {
      s.autopilot.mode = "fixed";
      s.autopilot.fixedHour = legacy.window_schedule_hour;
    }
    return s;
  }

  async saveSettings(accountId: string, settings: Settings): Promise<void> {
    await this.q(
      `INSERT INTO account_settings (account_id, data, updated_at) VALUES ($1, $2, $3)
       ON CONFLICT(account_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`,
      [accountId, JSON.stringify(settings), new Date().toISOString()]
    );
    const legacyHour = settings.autopilot.mode === "fixed" ? settings.autopilot.fixedHour : null;
    await this.q("UPDATE accounts SET window_schedule_hour = $1 WHERE id = $2", [legacyHour, accountId]);
  }

  async getPingSettings(accountId: string): Promise<PingSettings> {
    const rows = await this.q<Record<keyof PingSettings, number>>(
      "SELECT * FROM ping_settings WHERE account_id = $1",
      [accountId]
    );
    const row = rows[0];
    return {
      fiveHourReset: Boolean(row?.fiveHourReset),
      usage80: Boolean(row?.usage80),
      weeklyReset: Boolean(row?.weeklyReset),
    };
  }

  async savePingSettings(accountId: string, settings: PingSettings): Promise<void> {
    await this.q(
      `INSERT INTO ping_settings (account_id, fiveHourReset, usage80, weeklyReset) VALUES ($1, $2, $3, $4)
       ON CONFLICT (account_id) DO UPDATE SET fiveHourReset = excluded.fiveHourReset,
         usage80 = excluded.usage80, weeklyReset = excluded.weeklyReset`,
      [accountId, Number(settings.fiveHourReset), Number(settings.usage80), Number(settings.weeklyReset)]
    );
  }

  async voteWeather(accountId: string, tighter: boolean, now: Date): Promise<void> {
    await this.q(
      `INSERT INTO weather_votes (account_id, tighter, voted_at) VALUES ($1, $2, $3)
       ON CONFLICT (account_id) DO UPDATE SET tighter = excluded.tighter, voted_at = excluded.voted_at`,
      [accountId, Number(tighter), now.toISOString()]
    );
  }

  async getWeather(accountId: string, now: Date) {
    const cutoff = new Date(now.getTime() - 7 * 86_400_000).toISOString();
    const rows = await this.q<{ total: string; tighter: string; vote: number | null }>(
      `SELECT COUNT(*) AS total, COALESCE(SUM(tighter), 0) AS tighter,
        MAX(CASE WHEN account_id = $1 THEN tighter END) AS vote
       FROM weather_votes WHERE voted_at >= $2`,
      [accountId, cutoff]
    );
    const row = rows[0];
    return { total: Number(row?.total ?? 0), tighter: Number(row?.tighter ?? 0), vote: row?.vote == null ? null : Boolean(row.vote) };
  }

  // ---- history ----

  async snapshotsSince(accountId: string, sinceIso: string): Promise<Array<{ fetchedAt: string; snapshot: UsageSnapshot }>> {
    const rows = await this.q<{ fetched_at: string; data: string }>(
      "SELECT fetched_at, data FROM usage_snapshots WHERE account_id = $1 AND fetched_at >= $2 ORDER BY fetched_at",
      [accountId, sinceIso]
    );
    return rows.map((r) => ({ fetchedAt: r.fetched_at, snapshot: JSON.parse(r.data) as UsageSnapshot }));
  }

  /** Delete snapshots older than `beforeIso`; returns the number removed. */
  async pruneSnapshots(accountId: string, beforeIso: string): Promise<number> {
    await this.ready;
    const res = await this.pool.query("DELETE FROM usage_snapshots WHERE account_id = $1 AND fetched_at < $2", [
      accountId,
      beforeIso,
    ]);
    return res.rowCount ?? 0;
  }

  /** Retention for everything time-stamped: snapshots, alerts and the autopilot log. */
  async pruneOlderThan(accountId: string, beforeIso: string): Promise<number> {
    await this.ready;
    const a = await this.pruneSnapshots(accountId, beforeIso);
    const n = await this.pool.query("DELETE FROM notifications WHERE account_id = $1 AND created_at < $2", [
      accountId,
      beforeIso,
    ]);
    const r = await this.pool.query("DELETE FROM autopilot_runs WHERE account_id = $1 AND created_at < $2", [
      accountId,
      beforeIso,
    ]);
    const d = await this.pool.query("DELETE FROM drain_events WHERE account_id = $1 AND detected_at < $2", [
      accountId,
      beforeIso,
    ]);
    return a + (n.rowCount ?? 0) + (r.rowCount ?? 0) + (d.rowCount ?? 0);
  }

  /** The newest reading strictly before `beforeIso`, if any. */
  async snapshotBefore(accountId: string, beforeIso: string): Promise<{ fetchedAt: string; snapshot: UsageSnapshot } | null> {
    const rows = await this.q<{ fetched_at: string; data: string }>(
      "SELECT fetched_at, data FROM usage_snapshots WHERE account_id = $1 AND fetched_at < $2 ORDER BY fetched_at DESC LIMIT 1",
      [accountId, beforeIso]
    );
    return rows[0] ? { fetchedAt: rows[0].fetched_at, snapshot: JSON.parse(rows[0].data) as UsageSnapshot } : null;
  }

  // ---- drain detector ----

  /** Store a drain event unless the same one exists. Returns true when inserted. */
  async addDrainEvent(accountId: string, e: DrainEvent): Promise<boolean> {
    await this.ready;
    const res = await this.pool.query(
      `INSERT INTO drain_events (account_id, detected_at, kind, scope, from_pct, to_pct, minutes, note, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT DO NOTHING`,
      [accountId, e.detectedAt, e.kind, e.scope, e.fromPct, e.toPct, e.minutes, e.note, new Date().toISOString()]
    );
    return (res.rowCount ?? 0) > 0;
  }

  async listDrainEvents(accountId: string, limit = 20): Promise<DrainEventRow[]> {
    return this.q<DrainEventRow>(
      "SELECT * FROM drain_events WHERE account_id = $1 ORDER BY detected_at DESC, id DESC LIMIT $2",
      [accountId, limit]
    );
  }

  async lastDrainEventAt(accountId: string, kind: DrainKind, scope: DrainScope): Promise<string | null> {
    const rows = await this.q<{ detected_at: string }>(
      "SELECT detected_at FROM drain_events WHERE account_id = $1 AND kind = $2 AND scope = $3 ORDER BY detected_at DESC LIMIT 1",
      [accountId, kind, scope]
    );
    return rows[0]?.detected_at ?? null;
  }

  // ---- notifications (v2) ----

  /** Insert an alert unless one with the same dedupe key exists. Returns true when inserted. */
  async addNotificationOnce(accountId: string, kind: string, message: string, dedupeKey: string): Promise<boolean> {
    await this.ready;
    const res = await this.pool.query(
      "INSERT INTO notifications (account_id, kind, message, created_at, dedupe_key) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING",
      [accountId, kind, message, new Date().toISOString(), dedupeKey]
    );
    return (res.rowCount ?? 0) > 0;
  }

  async listNotifications(accountId: string, limit = 50): Promise<NotificationRow[]> {
    return this.q<NotificationRow>(
      "SELECT * FROM notifications WHERE account_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2",
      [accountId, limit]
    );
  }

  async unreadCount(accountId: string): Promise<number> {
    const rows = await this.q<{ n: string }>(
      "SELECT COUNT(*) AS n FROM notifications WHERE account_id = $1 AND read_at IS NULL",
      [accountId]
    );
    return Number(rows[0]?.n ?? 0);
  }

  async markNotificationsRead(accountId: string): Promise<void> {
    await this.q("UPDATE notifications SET read_at = $1 WHERE account_id = $2 AND read_at IS NULL", [
      new Date().toISOString(),
      accountId,
    ]);
  }

  // ---- autopilot run log ----

  /** Record a slot outcome once per slot key. Returns false if the slot was already handled. */
  async recordAutopilotRun(accountId: string, slotKey: string, status: AutopilotRunRow["status"], detail: string | null): Promise<boolean> {
    await this.ready;
    const res = await this.pool.query(
      "INSERT INTO autopilot_runs (account_id, slot_key, status, detail, created_at) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING",
      [accountId, slotKey, status, detail, new Date().toISOString()]
    );
    return (res.rowCount ?? 0) > 0;
  }

  async updateAutopilotRun(accountId: string, slotKey: string, status: AutopilotRunRow["status"], detail: string | null): Promise<void> {
    await this.q(
      "UPDATE autopilot_runs SET status = $1, detail = $2, updated_at = $3 WHERE account_id = $4 AND slot_key = $5",
      [status, detail, new Date().toISOString(), accountId, slotKey]
    );
  }

  /**
   * Claim a planned slot before acting on it. Succeeds for a new slot, for a
   * failed one (up to MAX attempts, at least 2 minutes apart) and for a claim
   * left stale by a crash (older than 5 minutes). Atomic, so one tick wins.
   */
  async claimAutopilotSlot(accountId: string, slotKey: string): Promise<boolean> {
    return this.tx(async (client) => {
      const res = await client.query<{ status: string; attempts: number; touched: string | null }>(
        `SELECT status, attempts, COALESCE(updated_at, created_at) AS touched
           FROM autopilot_runs WHERE account_id = $1 AND slot_key = $2 FOR UPDATE`,
        [accountId, slotKey]
      );
      const row = res.rows[0];
      const now = new Date();
      if (!row) {
        await client.query(
          "INSERT INTO autopilot_runs (account_id, slot_key, status, detail, created_at, attempts, updated_at) VALUES ($1, $2, 'claimed', NULL, $3, 1, $3)",
          [accountId, slotKey, now.toISOString()]
        );
        return true;
      }
      const ageMs = row.touched ? now.getTime() - Date.parse(row.touched) : Infinity;
      const retry =
        (row.status === "failed" && row.attempts < Store.MAX_SLOT_ATTEMPTS && ageMs >= 120_000) ||
        (row.status === "claimed" && ageMs >= 300_000);
      if (!retry) return false;
      await client.query(
        "UPDATE autopilot_runs SET status = 'claimed', attempts = attempts + 1, updated_at = $1 WHERE account_id = $2 AND slot_key = $3",
        [now.toISOString(), accountId, slotKey]
      );
      return true;
    });
  }

  static MAX_SLOT_ATTEMPTS = 3;

  /** Slot keys that are settled (done, skipped, in progress, or out of retries) since `sinceIso`. */
  async autopilotSlotKeys(accountId: string, sinceIso: string): Promise<Set<string>> {
    const retryCutoff = new Date(Date.now() - 120_000).toISOString();
    const staleCutoff = new Date(Date.now() - 300_000).toISOString();
    const rows = await this.q<{ slot_key: string }>(
      `SELECT slot_key FROM autopilot_runs WHERE account_id = $1 AND created_at >= $2
         AND NOT (status = 'failed' AND attempts < $3 AND COALESCE(updated_at, created_at) < $4)
         AND NOT (status = 'claimed' AND COALESCE(updated_at, created_at) < $5)`,
      [accountId, sinceIso, Store.MAX_SLOT_ATTEMPTS, retryCutoff, staleCutoff]
    );
    return new Set(rows.map((r) => r.slot_key));
  }

  async listAutopilotRuns(accountId: string, limit = 20): Promise<AutopilotRunRow[]> {
    return this.q<AutopilotRunRow>(
      "SELECT * FROM autopilot_runs WHERE account_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2",
      [accountId, limit]
    );
  }

  // ---- identity, reconnect, sharing ----

  /** Fill in identity learned after connect (profile lookup). Null leaves a field as it is. */
  async updateIdentity(id: string, displayName: string | null, orgId: string | null, orgName: string | null = null): Promise<void> {
    await this.q(
      `UPDATE accounts SET display_name = COALESCE($1, display_name), org_id = COALESCE($2, org_id),
         org_name = COALESCE($3, org_name) WHERE id = $4`,
      [displayName, orgId, orgName, id]
    );
  }

  /** Find an already-connected OAuth account by identity (org uuid first, then email). */
  async findByIdentity(email: string | null, orgId: string | null): Promise<Account | null> {
    for (const [column, value] of [["org_id", orgId], ["display_name", email]] as const) {
      if (!value) continue;
      const rows = await this.q<Account>(
        `SELECT * FROM accounts WHERE ${column} = $1 AND source <> 'local' ORDER BY created_at DESC LIMIT 1`,
        [value]
      );
      if (rows[0]) return this.decryptRow(rows[0]);
    }
    return null;
  }

  /**
   * Re-connect of an existing seat: replace its tokens in place (keeps history,
   * share links, fleet mapping) instead of creating a duplicate row. The first
   * known sign-up source wins.
   */
  async reconnect(id: string, tokens: OAuthTokens, source: string | null = null): Promise<void> {
    if ((await this.getAccount(id))?.source === "local") throw new LocalAccountError();
    // Let a running refresh finish first, or it would overwrite the new pair with the old grant's.
    await this.refreshing.get(id)?.catch(() => undefined);
    await this.q(
      `UPDATE accounts SET access_token = $1, refresh_token = $2, access_token_expires_at = $3,
         source = CASE WHEN source = 'oauth' THEN $4 ELSE source END WHERE id = $5`,
      [this.enc(tokens.access_token), this.enc(tokens.refresh_token), expiryIso(tokens), attributionSource(source), id]
    );
  }

  /** Read-only public share token for one seat (created on first use). */
  async ensureShareToken(id: string): Promise<string | null> {
    const rows = await this.q<{ share_token: string }>(
      "UPDATE accounts SET share_token = COALESCE(share_token, $1) WHERE id = $2 RETURNING share_token",
      [randomBytes(16).toString("hex"), id]
    );
    return rows[0]?.share_token ?? null;
  }

  async getAccountByShareToken(token: string): Promise<Account | null> {
    if (!token) return null;
    return this.decryptRow((await this.q<Account>("SELECT * FROM accounts WHERE share_token = $1", [token]))[0]);
  }

  /**
   * Restore account rows from /api/admin/export (ids and keys preserved, tokens
   * re-encrypted), all or nothing. An existing id is overwritten, except for
   * columns the backup does not contain (older exports lack the newer ones).
   */
  async importAccounts(rows: Array<Record<string, unknown>>): Promise<void> {
    const columns = [
      "id", "org_id", "org_name", "display_name", "access_token", "refresh_token", "access_token_expires_at",
      "api_key", "share_token", "source", "workspace_id", "window_schedule_hour", "window_fired_for",
      "ingest_key", "user_email", "created_at",
    ];
    await this.tx(async (client) => {
      for (const r of rows) {
        const value = (c: string): unknown => {
          if (c === "access_token" || c === "refresh_token") {
            if (typeof r[c] !== "string") throw new Error(`import: account ${String(r.id)} has no ${c}`);
            return this.enc(r[c] as string);
          }
          if (c === "source") return r.source ?? "oauth";
          if (c === "created_at") return r.created_at ?? new Date().toISOString();
          return r[c] ?? null;
        };
        const updates = columns.filter((c) => c !== "id" && r[c] !== undefined).map((c) => `${c} = excluded.${c}`);
        await client.query(
          `INSERT INTO accounts (${columns.join(", ")}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(", ")})
           ON CONFLICT (id) DO UPDATE SET ${updates.join(", ")}`,
          columns.map(value) as never[]
        );
      }
    });
  }

  // ---- team workspaces ----

  async createWorkspace(name: string, adminEmail: string | null, trialDays = 14): Promise<Workspace> {
    const now = Date.now();
    const rows = await this.q<Workspace>(
      `INSERT INTO workspaces (id, name, admin_email, admin_key, trial_ends_at, created_at)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [
        randomBytes(8).toString("hex"),
        name,
        adminEmail,
        `wk_${randomBytes(18).toString("hex")}`,
        new Date(now + trialDays * 86_400_000).toISOString(),
        new Date(now).toISOString(),
      ]
    );
    return rows[0];
  }

  async getWorkspace(id: string): Promise<Workspace | null> {
    return (await this.q<Workspace>("SELECT * FROM workspaces WHERE id = $1", [id]))[0] ?? null;
  }

  async getWorkspaceByKey(key: string): Promise<Workspace | null> {
    if (!key) return null;
    return (await this.q<Workspace>("SELECT * FROM workspaces WHERE admin_key = $1", [key]))[0] ?? null;
  }

  async setAccountWorkspace(accountId: string, workspaceId: string | null): Promise<void> {
    await this.q("UPDATE accounts SET workspace_id = $1 WHERE id = $2", [workspaceId, accountId]);
  }

  async setWorkspacePlan(id: string, plan: string): Promise<void> {
    await this.q("UPDATE workspaces SET plan = $1 WHERE id = $2", [plan, id]);
  }

  // ---- rescue log ----

  async logRescue(e: { accountId: string; modelRequested: string; modelServed: string; attempts: number; rescued: boolean; ok: boolean }): Promise<void> {
    await this.q(
      `INSERT INTO rescue_events (account_id, ts, model_requested, model_served, attempts, rescued, ok)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [e.accountId, new Date().toISOString(), e.modelRequested, e.modelServed, e.attempts, Number(e.rescued), Number(e.ok)]
    );
  }

  // ---- account lifecycle ----

  async rotateApiKey(accountId: string): Promise<string> {
    const apiKey = randomBytes(24).toString("hex");
    await this.q("UPDATE accounts SET api_key = $1 WHERE id = $2", [apiKey, accountId]);
    return apiKey;
  }

  /** Permanently delete an account and everything stored for it. */
  async deleteAccount(accountId: string): Promise<void> {
    await this.tx(async (client) => {
      for (const table of ["usage_snapshots", "notifications", "account_settings", "autopilot_runs", "ping_settings", "weather_votes", "drain_events", "rescue_events"]) {
        await client.query(`DELETE FROM ${table} WHERE account_id = $1`, [accountId]);
      }
      // Page views stay (they are site traffic), but no longer point at the deleted account.
      await client.query("UPDATE analytics_events SET account_id = NULL WHERE account_id = $1", [accountId]);
      await client.query("DELETE FROM accounts WHERE id = $1", [accountId]);
    });
  }

  // ---- site analytics (page views) ----

  async recordAnalyticsEvent(e: AnalyticsEventInput): Promise<void> {
    await this.q(
      `INSERT INTO analytics_events (ts, path, referrer, user_agent, session_id, account_id, authenticated, utm_source)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        (e.ts ?? new Date()).toISOString(),
        e.path.slice(0, 300),
        e.referrer ? e.referrer.slice(0, 500) : null,
        e.userAgent ? e.userAgent.slice(0, 400) : null,
        e.sessionId,
        e.accountId,
        e.accountId ? 1 : 0,
        e.utmSource ? e.utmSource.slice(0, 100) : null,
      ]
    );
  }

  /** Log a page view or funnel step ("connect_click", "oauth_complete"...), stored as path "event:<kind>". */
  async trackEvent(e: { sessionId?: string | null; kind: string; path?: string | null; source?: string | null; accountId?: string | null }): Promise<void> {
    await this.recordAnalyticsEvent({
      path: e.kind === "pageview" ? e.path ?? "/" : `event:${e.kind}`,
      referrer: null,
      userAgent: null,
      sessionId: e.sessionId ?? null,
      accountId: e.accountId ?? null,
      utmSource: e.source ?? null,
    });
  }

  /** Delete page views older than `beforeIso`. Returns rows removed. */
  async pruneAnalytics(beforeIso: string): Promise<number> {
    await this.ready;
    const res = await this.pool.query("DELETE FROM analytics_events WHERE ts < $1", [beforeIso]);
    return res.rowCount ?? 0;
  }

  /**
   * Aggregate page views since an ISO time, or over the last N days. Referrers are grouped by host;
   * `ownHost` (this site) counts as internal navigation and is left out.
   */
  async analyticsSummary(since: string | number, ownHost: string | null = null, top = 10): Promise<AnalyticsSummary> {
    const sinceIso = typeof since === "number" ? new Date(Date.now() - since * 86_400_000).toISOString() : since;
    const totalsRows = await this.q<{ visits: string; sessions: string; users: string; authed: string }>(
      `SELECT COUNT(*) AS visits, COUNT(DISTINCT session_id) AS sessions,
              COUNT(DISTINCT account_id) AS users, COALESCE(SUM(authenticated), 0) AS authed
       FROM analytics_events WHERE ts >= $1`,
      [sinceIso]
    );
    const totals = totalsRows[0];
    const topPaths = (
      await this.q<{ key: string; count: string }>(
        `SELECT path AS key, COUNT(*) AS count FROM analytics_events WHERE ts >= $1
         GROUP BY path ORDER BY count DESC, path LIMIT $2`,
        [sinceIso, top]
      )
    ).map((r) => ({ key: r.key, count: Number(r.count) }));
    const funnelRows = (
      await this.q<{ key: string; count: string }>(
        `SELECT path AS key, COUNT(DISTINCT session_id) AS count FROM analytics_events
         WHERE ts >= $1 AND path LIKE 'event:%' GROUP BY path ORDER BY count DESC`,
        [sinceIso]
      )
    ).map((r) => ({ key: r.key.replace("event:", ""), count: Number(r.count) }));
    const refRows = await this.q<{ path: string; referrer: string | null; utm_source: string | null }>(
      `SELECT path, referrer, utm_source FROM analytics_events WHERE ts >= $1`,
      [sinceIso]
    );
    const refCounts = new Map<string, number>();
    const sources = new Map<string, AnalyticsSummary["bySource"][number]>();
    for (const r of refRows) {
      let host: string | null = null;
      if (r.referrer) {
        try {
          host = new URL(r.referrer).host.replace(/^www\./, "");
        } catch {
          host = null;
        }
      }
      const internal = Boolean(host && ownHost && host === ownHost.replace(/^www\./, ""));
      const source = r.utm_source ?? (internal ? null : host) ?? "(direct)";
      const s = sources.get(source) ?? { source, visits: 0, connect_clicks: 0, oauth_completes: 0 };
      if (!r.path.startsWith("event:")) s.visits++;
      else if (r.path === "event:connect_click") s.connect_clicks++;
      else if (r.path === "event:oauth_complete") s.oauth_completes++;
      sources.set(source, s);
      if (internal) continue; // internal navigation
      const key = host ?? (r.utm_source ? `utm:${r.utm_source}` : "(direct)");
      refCounts.set(key, (refCounts.get(key) ?? 0) + 1);
    }
    const topReferrers = [...refCounts]
      .map(([key, count]) => ({ key, count }))
      .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key))
      .slice(0, top);
    const daily = (
      await this.q<{ date: string; visits: string; sessions: string }>(
        `SELECT substr(ts, 1, 10) AS date, COUNT(*) AS visits, COUNT(DISTINCT session_id) AS sessions
         FROM analytics_events WHERE ts >= $1 GROUP BY date ORDER BY date`,
        [sinceIso]
      )
    ).map((r) => ({ date: r.date, visits: Number(r.visits), sessions: Number(r.sessions) }));
    const returning = await this.q<{ n: string }>(
      `SELECT COUNT(*) AS n FROM (
         SELECT session_id FROM analytics_events
         WHERE ts >= $1 AND session_id IS NOT NULL AND path NOT LIKE 'event:%'
         GROUP BY session_id HAVING COUNT(DISTINCT substr(ts, 1, 10)) > 1) AS returning_sessions`,
      [sinceIso]
    );
    const rescue = (
      await this.q<{ requests: string; rescued: string; succeeded: string; refusals: string }>(
        `SELECT COUNT(*) AS requests, COALESCE(SUM(rescued), 0) AS rescued, COALESCE(SUM(ok), 0) AS succeeded,
                COALESCE(SUM(attempts) - COUNT(*), 0) AS refusals
         FROM rescue_events WHERE ts >= $1`,
        [sinceIso]
      )
    )[0];
    return {
      ...(typeof since === "number" ? { days: since } : {}),
      since: sinceIso,
      totalVisits: Number(totals?.visits ?? 0),
      uniqueSessions: Number(totals?.sessions ?? 0),
      authenticatedUsers: Number(totals?.users ?? 0),
      authenticatedVisits: Number(totals?.authed ?? 0),
      topReferrers,
      topPaths,
      funnel: funnelRows,
      daily,
      returningSessions: Number(returning[0]?.n ?? 0),
      bySource: [...sources.values()].sort((a, b) => b.visits - a.visits || a.source.localeCompare(b.source)).slice(0, 20),
      rescue: {
        requests: Number(rescue?.requests ?? 0),
        rescued: Number(rescue?.rescued ?? 0),
        succeeded: Number(rescue?.succeeded ?? 0),
        refusals: Number(rescue?.refusals ?? 0),
      },
    };
  }

  async getAccounts(ids: string[]): Promise<Account[]> {
    const out: Account[] = [];
    for (const id of ids) {
      const a = await this.getAccount(id);
      if (a) out.push(a);
    }
    return out;
  }

  /** Account whose window ping should fire at `now` (checked once per minute). */
  async dueWindowPing(now: Date): Promise<Account | null> {
    const hour = now.getHours();
    const today = now.toISOString().slice(0, 10);
    const rows = await this.q<Account>(
      "SELECT * FROM accounts WHERE source <> 'local' AND window_schedule_hour = $1 AND (window_fired_for IS NULL OR window_fired_for != $2)",
      [hour, today]
    );
    return this.decryptRow(rows[0]);
  }

  async markWindowFired(accountId: string, date: string): Promise<void> {
    await this.q("UPDATE accounts SET window_fired_for = $1 WHERE id = $2", [date, accountId]);
  }

  // ---- users and login sessions ----

  /** Creates a user; returns null when the email is already taken. `email` must already be normalized. */
  async createUser(email: string, passwordHash: string): Promise<UserRow | null> {
    const rows = await this.q<UserRow>(
      `INSERT INTO users (id, email, password_hash, created_at) VALUES ($1, $2, $3, $4)
       ON CONFLICT (email) DO NOTHING RETURNING id::text AS id, email, password_hash, created_at`,
      [randomUUID(), email, passwordHash, new Date().toISOString()]
    );
    return rows[0] ?? null;
  }

  async getUserByEmail(email: string): Promise<UserRow | null> {
    return (
      (await this.q<UserRow>("SELECT id::text AS id, email, password_hash, created_at FROM users WHERE email = $1", [email]))[0] ?? null
    );
  }

  /** Admin: users with last-seen and whether a Claude account is connected. */
  async listUsersWithState(): Promise<Array<{
    id: string; email: string; createdAt: string; lastSeen: string | null; connected: boolean;
  }>> {
    return this.q(
      `SELECT u.id::text AS id, u.email, u.created_at AS "createdAt",
              (SELECT MAX(s.created_at) FROM user_sessions s WHERE s.user_id = u.id) AS "lastSeen",
              EXISTS (SELECT 1 FROM accounts a WHERE a.user_email = u.email) AS connected
       FROM users u ORDER BY u.created_at DESC`
    );
  }

  /** Starts a login session and returns its secret token (only a SHA-256 of it is stored). */
  async createUserSession(userId: string, ttlMs = USER_SESSION_TTL_MS): Promise<string> {
    const token = randomBytes(32).toString("base64url");
    const now = new Date();
    await this.q("DELETE FROM user_sessions WHERE expires_at < $1", [now.toISOString()]);
    await this.q("INSERT INTO user_sessions (token_hash, user_id, created_at, expires_at) VALUES ($1, $2, $3, $4)", [
      sha256(token),
      userId,
      now.toISOString(),
      new Date(now.getTime() + ttlMs).toISOString(),
    ]);
    return token;
  }

  /** The user behind a live session token, or null when unknown or expired. */
  async getUserBySessionToken(token: string): Promise<Omit<UserRow, "password_hash"> | null> {
    if (!token) return null;
    const rows = await this.q<Omit<UserRow, "password_hash">>(
      `SELECT u.id::text AS id, u.email, u.created_at FROM user_sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = $1 AND s.expires_at > $2`,
      [sha256(token), new Date().toISOString()]
    );
    return rows[0] ?? null;
  }

  async deleteUserSession(token: string): Promise<void> {
    if (!token) return;
    await this.q("DELETE FROM user_sessions WHERE token_hash = $1", [sha256(token)]);
  }

  /** Records `email` as the owner of these accounts, but only where no owner is set yet. */
  async claimAccountsForUser(email: string, accountIds: string[]): Promise<void> {
    if (accountIds.length === 0) return;
    await this.q("UPDATE accounts SET user_email = $1 WHERE id = ANY($2::text[]) AND user_email IS NULL", [email, accountIds]);
  }

  /** Account ids owned by this user, oldest first. */
  async listAccountIdsForUser(email: string): Promise<string[]> {
    const rows = await this.q<{ id: string }>("SELECT id FROM accounts WHERE user_email = $1 ORDER BY created_at", [email]);
    return rows.map((r) => r.id);
  }
}
