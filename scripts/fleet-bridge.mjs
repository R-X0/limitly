#!/usr/bin/env node
/**
 * Limitly → claude-fleet bridge. 100% limitly-side: works against the STOCK
 * fleet admin API, no fleet code changes, no fleet redeploy required.
 *
 * What it does:
 *   IMPORT  every limitly account (harvested via the "Connect Claude" OAuth
 *           tracker flow) becomes a fleet account. The fleet exchanges the
 *           refresh token itself (rotating it) and thereafter owns refreshing.
 *           A 409 ("login belongs to X, already in the fleet") becomes a
 *           replace-token on that existing row instead of a duplicate.
 *
 *   SYNC    keeps limitly's own tokens valid WITHOUT the two sides ever
 *           invalidating each other's single-use rotating refresh tokens:
 *             1. GET /api/accounts/:id/token      → fleet's current refresh token
 *             2. limitly refreshes with it        → new access + new refresh
 *             3. POST .../replace-token (new refresh) → fleet rotates once more
 *                and stores the newest pair
 *             4. GET /api/accounts/:id/token      → final refresh token
 *             5. limitly stores: access token from (2), refresh token from (4)
 *           The access token from (2) stays valid until its natural expiry even
 *           though the refresh token rotated again in (3). Both sides always
 *           end consistent; any race self-heals on the next sync.
 *
 * Env:
 *   FLEET_BASE_URL        e.g. https://claude-fleet-production.up.railway.app
 *   FLEET_ADMIN_PASSWORD  admin password on the fleet service
 *   LIMITLY_DB            path to limitly's claude-usage.db (Node 22+ for node:sqlite)
 *   IMPORT_NAME_PREFIX    fleet account name prefix (default "limitly")
 *   SYNC_MINUTES          sync interval in --loop mode (default 15)
 *   REFRESH_MARGIN_MINUTES  refresh when access token expires within this (default 45)
 *   OAUTH_CLIENT_ID       default: the Claude Code client id
 *   DRY_RUN=1             log actions without writing to limitly's DB
 *
 * Usage:
 *   node scripts/fleet-bridge.mjs           # import + sync once
 *   node scripts/fleet-bridge.mjs --loop    # every SYNC_MINUTES forever
 */
// node:sqlite needs Node 22.5+; Railway's default Node 20 doesn't have it, so
// fall back to better-sqlite3 (already a core dependency, same prepare/run API).
// When DATABASE_URL is set (mac-latest Postgres store), read/write PG instead,
// decrypting/encrypting tokens with the same key as the core Store.
let DatabaseSync;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch {
  DatabaseSync = (await import('better-sqlite3')).default;
}

let db;
let dec = (v) => v;
let enc = (v) => v;
if (process.env.DATABASE_URL) {
  const { Pool } = await import('pg');
  const { decryptToken, encryptToken, parseKey } = await import(new URL('../packages/core/dist/src/tokenCrypto.js', import.meta.url));
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  // SQLite ?-placeholders → PG $n, and SQLite INSERT OR IGNORE/REPLACE → ON CONFLICT.
  const pgSql = (sql) => {
    let i = 0;
    return sql.replace(/\?/g, () => `$${++i}`);
  };
  db = {
    exec: (sql) => pool.query(sql),
    prepare: (sql) => ({
      all: async (...args) => (await pool.query(pgSql(sql), args)).rows,
      get: async (...args) => (await pool.query(pgSql(sql), args)).rows[0],
      run: async (...args) => pool.query(pgSql(sql), args),
    }),
  };
  if (process.env.TOKEN_ENCRYPTION_KEY) {
    const key = parseKey(process.env.TOKEN_ENCRYPTION_KEY);
    dec = (v) => (v ? decryptToken(v, key) : v);
    enc = (v) => (v ? encryptToken(v, key) : v);
  }
} else {
  const d = new DatabaseSync(process.env.LIMITLY_DB);
  db = { exec: (sql) => d.exec(sql), prepare: (sql) => d.prepare(sql) };
}

const FLEET = process.env.FLEET_BASE_URL?.replace(/\/+$/, '');
const PASSWORD = process.env.FLEET_ADMIN_PASSWORD;
const DB_PATH = process.env.LIMITLY_DB;
const PREFIX = process.env.IMPORT_NAME_PREFIX || 'limitly';
const SYNC_MINUTES = Number(process.env.SYNC_MINUTES || 15);
const MARGIN_MS = Number(process.env.REFRESH_MARGIN_MINUTES || 45) * 60_000;
const CLIENT_ID = process.env.OAUTH_CLIENT_ID || '9d1c250a-e61b-44d9-88ed-5944d1962f5e';
const TOKEN_URL = process.env.OAUTH_TOKEN_URL || 'https://platform.claude.com/v1/oauth/token';
const DRY = process.env.DRY_RUN === '1';
const LOOP = process.argv.includes('--loop');

if (!FLEET || !PASSWORD || !DB_PATH) {
  console.error('need FLEET_BASE_URL, FLEET_ADMIN_PASSWORD, LIMITLY_DB');
  process.exit(2);
}

// ---- stock fleet admin API ----
let cookie = '';
async function fleet(path, opts = {}, retried = false) {
  const res = await fetch(`${FLEET}${path}`, {
    ...opts,
    headers: { 'content-type': 'application/json', cookie, ...(opts.headers || {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
    signal: AbortSignal.timeout(30_000),
  });
  if (res.status === 401 && !retried) { await login(); return fleet(path, opts, true); }
  const text = await res.text();
  let json; try { json = JSON.parse(text); } catch { json = { raw: text }; }
  return { status: res.status, json };
}
async function login() {
  const res = await fetch(`${FLEET}/admin/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: PASSWORD }),
  });
  if (!res.ok) throw new Error(`fleet admin login failed: ${res.status}`);
  cookie = (res.headers.get('set-cookie') || '').split(';')[0];
}

/** Refresh against Anthropic exactly like the Claude CLI does. */
async function anthropicRefresh(refreshToken) {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json', 'user-agent': 'claude-cli/2.1.322 (external, cli)' },
    body: JSON.stringify({ grant_type: 'refresh_token', client_id: CLIENT_ID, refresh_token: refreshToken }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`anthropic refresh failed: ${res.status} ${await res.text()}`);
  const j = await res.json();
  if (!j.access_token || !j.refresh_token) throw new Error('refresh response missing tokens');
  return j;
}

await db.exec(`CREATE TABLE IF NOT EXISTS fleet_bridge_map (
  limitly_id TEXT PRIMARY KEY,
  fleet_id TEXT NOT NULL,
  imported_at TEXT NOT NULL DEFAULT (${process.env.DATABASE_URL ? "now()::text" : "datetime('now')"})
)`);

// Seed mappings from prod's FLEET_SYNC_MAP env ("limitlyId=fleetAccId,...") so
// accounts already synced by the older deployment are never double-imported.
const OR_IGNORE = process.env.DATABASE_URL ? "" : "OR IGNORE";
const OR_REPLACE = process.env.DATABASE_URL ? "" : "OR REPLACE";
const ON_CONFLICT_REPLACE = process.env.DATABASE_URL
  ? "ON CONFLICT(limitly_id) DO UPDATE SET fleet_id=EXCLUDED.fleet_id"
  : "";
for (const pair of (process.env.FLEET_SYNC_MAP || '').split(',').filter(Boolean)) {
  const [lid, fid] = pair.split('=');
  if (lid && fid) await db.prepare(`INSERT ${OR_IGNORE} INTO fleet_bridge_map (limitly_id, fleet_id) VALUES (?, ?) ${process.env.DATABASE_URL ? "ON CONFLICT DO NOTHING" : ""}`).run(lid.trim(), fid.trim());
}

const expiryIso = (ms) => new Date(ms).toISOString();
const setTokens = async (id, access, refresh, expiresAtIso) => {
  if (DRY) return;
  await db.prepare('UPDATE accounts SET access_token=?, refresh_token=?, access_token_expires_at=? WHERE id=?')
    .run(enc(access), enc(refresh), expiresAtIso, id);
};

async function importAccounts() {
  const rows = await db.prepare(
    `SELECT a.id, a.refresh_token, a.access_token, a.access_token_expires_at
     FROM accounts a LEFT JOIN fleet_bridge_map m ON m.limitly_id = a.id
     WHERE m.limitly_id IS NULL`).all();
  for (const a of rows) {
    try {
      const name = `${PREFIX}-${a.id}`;
      if (DRY) { console.log(`[import][dry] ${name}`); continue; }
      let { status, json } = await fleet('/api/accounts', {
        method: 'POST',
        body: {
          name, token_type: 'oauth',
          refresh_token: dec(a.refresh_token),
          access_token: dec(a.access_token),
          access_expires_at: a.access_token_expires_at,
        },
      });
      let existingId = null;
      if (status === 409 && json.existing?.id) {
        existingId = json.existing.id;
        console.log(`[import] ${name}: already in fleet as ${json.existing.name} (${existingId}), replacing token`);
        ({ status, json } = await fleet(`/api/accounts/${existingId}/replace-token`, {
          method: 'POST', body: { access_token: a.refresh_token },
        }));
      }
      const fleetId = json.id ?? existingId;
      if (status >= 200 && status < 300 && fleetId && json.ok !== false) {
        await db.prepare(`INSERT ${OR_REPLACE} INTO fleet_bridge_map (limitly_id, fleet_id) VALUES (?, ?) ${ON_CONFLICT_REPLACE}`).run(a.id, fleetId);
        console.log(`[import] ${name} → fleet ${fleetId}`);
        // The fleet's exchange SPENT our original refresh token; adopt the fleet's
        // current one right away so a limitly-side 401 refresh never uses the spent one.
        const tok = await fleet(`/api/accounts/${fleetId}/token`);
        if (tok.status === 200 && tok.json.token) {
          await db.prepare('UPDATE accounts SET refresh_token=? WHERE id=?').run(enc(tok.json.token), a.id);
        } else {
          console.error(`[import] ${name}: token readback ${tok.status} (next sync heals)`);
        }
      } else {
        console.error(`[import] ${name} FAILED ${status}: ${json.error || JSON.stringify(json).slice(0, 300)}`);
      }
    } catch (e) {
      console.error(`[import] ${PREFIX}-${a.id} threw:`, e.message || e);
    }
  }
  if (!rows.length) console.log('[import] nothing new');
}

async function syncOne(m) {
  const a = await db.prepare('SELECT id, refresh_token, access_token_expires_at FROM accounts WHERE id=?').get(m.limitly_id);
  if (!a) return console.error(`[sync] ${m.limitly_id}: limitly row gone`);
  const myRefresh = dec(a.refresh_token);

  // 1. fleet's current refresh token (stock endpoint returns refreshToken for oauth rows)
  const t1 = await fleet(`/api/accounts/${m.fleet_id}/token`);
  if (t1.status !== 200 || !t1.json.token) {
    return console.error(`[sync] ${m.limitly_id}: fleet token fetch ${t1.status}: ${t1.json.error || 'no token (archived? needs_reauth?)'}`);
  }
  // Adopt the fleet's refresh token whenever it drifted (fleet rotates on its own).
  if (t1.json.token !== dec(a.refresh_token) && !DRY) {
    await db.prepare('UPDATE accounts SET refresh_token=? WHERE id=?').run(enc(t1.json.token), m.limitly_id);
  }
  // A full-OAuth grant (sk-ant-ort01) on OUR side beats the fleet's stale setup
  // access token (sk-ant-oat01): re-key the fleet with it BEFORE deciding the
  // protocol, otherwise the fleet's revoked oat overwrites our fresh grant.
  if (myRefresh.startsWith('sk-ant-ort') && !t1.json.token.startsWith('sk-ant-ort') && !DRY) {
    console.log(`[sync] ${m.limitly_id}: re-keying fleet with our full OAuth refresh token`);
    const rep = await fleet(`/api/accounts/${m.fleet_id}/replace-token`, {
      method: 'POST', body: { access_token: myRefresh },
    });
    if (rep.status !== 200) console.error(`[sync] ${m.limitly_id}: replace-token ${rep.status}: ${rep.json.error || ''}`);
    const t1b = await fleet(`/api/accounts/${m.fleet_id}/token`);
    if (t1b.status === 200 && t1b.json.token) t1.json.token = t1b.json.token;
  }
  // Setup-token accounts (sk-ant-oat01-...): the fleet credential is ALREADY a
  // long-lived ACCESS token, not a refresh token. Using it in the refresh grant
  // returns invalid_grant. Just adopt it directly — no refresh dance needed.
  if (t1.json.token.startsWith('sk-ant-oat') && !myRefresh.startsWith('sk-ant-ort')) {
    const expiresAt = expiryIso(Date.now() + 180 * 86400_000);
    await setTokens(m.limitly_id, t1.json.token, t1.json.token, expiresAt);
    console.log(`[sync] ${m.limitly_id}: adopted setup token (long-lived access token)`);
    return;
  }
  const expiresMs = a.access_token_expires_at ? Date.parse(a.access_token_expires_at) : 0;
  if (expiresMs - Date.now() > MARGIN_MS) return; // still fresh, nothing to do
  if (DRY) return console.log(`[sync][dry] ${m.limitly_id}: would refresh`);

  // 2. refresh ourselves → new access + new refresh. If the fleet's token was
  // spent by a previous failed run, fall back to our own stored one.
  let fresh;
  try {
    fresh = await anthropicRefresh(t1.json.token);
  } catch (e) {
    if (a.refresh_token && dec(a.refresh_token) !== t1.json.token) {
      console.error(`[sync] ${m.limitly_id}: fleet token spent (${e.message}), trying stored token`);
      fresh = await anthropicRefresh(dec(a.refresh_token));
    } else throw e;
  }
  // Persist IMMEDIATELY: a crash before the next steps must never lose the
  // only live refresh token.
  const expiresAt = expiryIso(Date.now() + (typeof fresh.expires_in === 'number' ? fresh.expires_in * 1000 : 3600_000));
  await setTokens(a.id, fresh.access_token, fresh.refresh_token, expiresAt);

  // 3. hand the new refresh token back so the fleet stays the source of truth
  const rep = await fleet(`/api/accounts/${m.fleet_id}/replace-token`, {
    method: 'POST', body: { access_token: fresh.refresh_token },
  });
  if (rep.status !== 200 || rep.json.ok === false) {
    // Our DB already holds fresh.refresh_token (step 2), so nothing is lost;
    // next sync retries the push (and falls back to it if the fleet's is spent).
    console.error(`[sync] ${m.limitly_id}: replace-token ${rep.status}: ${rep.json.error || ''} (retry next sync)`);
  }
  // 4. read back the fleet's final refresh token (it rotated once more in step 3)
  const t2 = await fleet(`/api/accounts/${m.fleet_id}/token`);
  const finalRefresh = (t2.status === 200 && t2.json.token) || fresh.refresh_token;
  // 5. store: our access token from step 2 + the fleet's final refresh token
  await setTokens(a.id, fresh.access_token, finalRefresh, expiresAt);
  console.log(`[sync] ${m.limitly_id}: refreshed via fleet ${m.fleet_id}, access token expires ${expiresAt}`);
}

async function syncTokens() {
  const rows = await db.prepare('SELECT limitly_id, fleet_id FROM fleet_bridge_map').all();
  for (const m of rows) {
    try { await syncOne(m); } catch (e) { console.error(`[sync] ${m.limitly_id}:`, e.message || e); }
  }
  if (rows.length) console.log(`[sync] done (${rows.length} mapped, fresh ones skipped)`);
}

async function once() {
  await login();
  await importAccounts();
  await syncTokens();
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
if (LOOP) {
  console.log(`[loop] every ${SYNC_MINUTES} min`);
  // Sequential loop: no overlapping runs (two runs must never spend the same
  // single-use token), and a failed round never kills the process.
  while (true) {
    await once().catch((e) => console.error('[loop]', e));
    await sleep(SYNC_MINUTES * 60_000);
  }
} else {
  await once();
}
