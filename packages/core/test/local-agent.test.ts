/**
 * Local-agent accounts: no Claude credentials on the server; usage arrives as
 * the `rate_limits` percentages Claude Code gives its statusline.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import Database from "better-sqlite3";
import { Store, LocalAccountError } from "../src/db.js";
import { rawFromRateLimits, parseUsage, RateLimitsValidationError } from "../src/usage.js";

const NOW = new Date("2026-12-03T12:00:00Z");
const sec = (iso: string) => Date.parse(iso) / 1000;
const near = (a: number | null | undefined, b: number) => assert.ok(a !== null && a !== undefined && Math.abs(a - b) < 1e-9, `${a} != ${b}`);
const newStore = () => {
  const dir = mkdtempSync(path.join(tmpdir(), "cu-local-"));
  return { store: new Store(path.join(dir, "t.db"), { encryptionKey: randomBytes(32) }), file: path.join(dir, "t.db") };
};

test("rate_limits become a snapshot with 0-1 fractions, correct resets and burn-rate math", () => {
  const raw = rawFromRateLimits(
    {
      five_hour: { used_percentage: 23.5, resets_at: sec("2026-12-03T14:00:00Z") },
      seven_day: { used_percentage: 41.2, resets_at: sec("2026-12-08T09:00:00Z") },
    },
    NOW
  );
  const snap = parseUsage(raw, NOW);
  near(snap.fiveHour?.pct, 0.235);
  assert.equal(snap.fiveHour?.resetsAt, "2026-12-03T14:00:00.000Z");
  assert.equal(snap.fiveHour?.startedAt, "2026-12-03T09:00:00.000Z");
  near(snap.weekly.pct, 0.412);
  assert.equal(snap.weekly.resetsAt, "2026-12-08T09:00:00.000Z");
  assert.ok(snap.burnRateEta === null || Date.parse(snap.burnRateEta) <= Date.parse("2026-12-03T14:00:00Z"));
});

test("either window may be missing, but not both; bad values are rejected", () => {
  const onlyWeek = parseUsage(rawFromRateLimits({ seven_day: { used_percentage: 10, resets_at: sec("2026-12-05T00:00:00Z") } }, NOW), NOW);
  assert.equal(onlyWeek.fiveHour, null);
  near(onlyWeek.weekly.pct, 0.1);
  const bad: unknown[] = [
    null,
    {},
    { five_hour: { used_percentage: "50", resets_at: sec("2026-12-03T14:00:00Z") } },
    { five_hour: { used_percentage: -1, resets_at: sec("2026-12-03T14:00:00Z") } },
    { five_hour: { used_percentage: 50, resets_at: "2026-12-03T14:00:00Z" } },
    { five_hour: { used_percentage: 50, resets_at: sec("2027-06-01T00:00:00Z") } },
    { five_hour: { used_percentage: 50, resets_at: 1738425600 } }, // years in the past
  ];
  for (const b of bad) assert.throws(() => rawFromRateLimits(b as any, NOW), RateLimitsValidationError, JSON.stringify(b));
  // Over 100% (possible on spend limits) is capped instead of rejected.
  const over = parseUsage(rawFromRateLimits({ five_hour: { used_percentage: 130, resets_at: sec("2026-12-03T14:00:00Z") } }, NOW), NOW);
  assert.equal(over.fiveHour?.pct, 1);
});

test("local accounts hold no Claude token, have their own ingest key and are skipped by polling", async () => {
  const { store } = newStore();
  const oauth = store.createAccount({ access_token: "AT", refresh_token: "RT", expires_in: 3600 }, null, null);
  const local = store.createLocalAccount(null);
  assert.equal(local.source, "local");
  assert.equal(oauth.source, "oauth");
  assert.equal(local.access_token, "");
  assert.match(local.ingest_key ?? "", /^lik_[a-f0-9]{48}$/);
  assert.equal(oauth.ingest_key, null);
  assert.equal(store.getAccountByIngestKey(local.ingest_key!)?.id, local.id);
  assert.equal(store.getAccountByIngestKey(""), null);
  assert.equal(store.getAccountByIngestKey(oauth.api_key), null, "the read-only CLI key is not an ingest key");
  await assert.rejects(store.getValidAccessToken(local), LocalAccountError);
  await assert.rejects(store.forceRefreshToken(local), LocalAccountError);
  assert.deepEqual(store.listAccountIds("oauth"), [oauth.id]);
  assert.deepEqual(new Set(store.listAccountIds()), new Set([oauth.id, local.id]));
  const old = local.ingest_key!;
  const fresh = store.rotateIngestKey(local.id);
  assert.notEqual(fresh, old);
  assert.equal(store.getAccountByIngestKey(old), null);
  assert.equal(store.getAccountByIngestKey(fresh)?.id, local.id);
  assert.equal(store.rotateIngestKey(oauth.id) && store.getAccount(oauth.id)?.ingest_key, null, "oauth accounts never get one");
  store.setWindowSchedule(local.id, 12);
  assert.equal(store.dueWindowPing(new Date(2026, 11, 3, 12, 0)), null, "no server-side window pings for local accounts");
});

test("an existing database without the new columns is migrated in place", () => {
  const { file } = newStore();
  const db = new Database(file);
  db.exec("DROP INDEX IF EXISTS idx_accounts_ingest_key");
  db.exec("CREATE TABLE accounts_old AS SELECT id, org_id, display_name, access_token, refresh_token, access_token_expires_at, api_key, window_schedule_hour, window_fired_for, created_at FROM accounts");
  db.exec("DROP TABLE accounts; ALTER TABLE accounts_old RENAME TO accounts;");
  db.prepare("INSERT INTO accounts (id, access_token, refresh_token, api_key, created_at) VALUES ('legacy', 'x', 'y', 'k', datetime('now'))").run();
  db.close();
  const store = new Store(file, { encryptionKey: randomBytes(32) });
  assert.equal(store.listAccountIds("oauth").includes("legacy"), true);
  const local = store.createLocalAccount(null);
  assert.equal(store.getAccountByIngestKey(local.ingest_key!)?.id, local.id);
});
