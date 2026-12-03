/**
 * Local-agent accounts: no Claude credentials on the server; usage arrives as
 * the `rate_limits` percentages Claude Code gives its statusline.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { Store, LocalAccountError } from "../src/db.js";
import { rawFromRateLimits, parseUsage, RateLimitsValidationError } from "../src/usage.js";
import { newDatabaseUrl, sql, startPostgres, stopPostgres } from "./testdb.js";

const NOW = new Date("2026-12-03T12:00:00Z");
const sec = (iso: string) => Date.parse(iso) / 1000;
const near = (a: number | null | undefined, b: number) => assert.ok(a !== null && a !== undefined && Math.abs(a - b) < 1e-9, `${a} != ${b}`);
async function newStore(): Promise<Store> {
  return new Store("t.db", { encryptionKey: randomBytes(32), connectionString: await newDatabaseUrl() });
}

before(() => startPostgres());
after(() => stopPostgres());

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
  const store = await newStore();
  try {
    const oauth = await store.createAccount({ access_token: "AT", refresh_token: "RT", expires_in: 3600 }, null, null);
    const local = await store.createLocalAccount(null);
    assert.equal(local.source, "local");
    assert.equal(oauth.source, "oauth");
    assert.equal(local.access_token, "");
    assert.match(local.ingest_key ?? "", /^lik_[a-f0-9]{48}$/);
    assert.equal(oauth.ingest_key, null);
    assert.equal((await store.getAccountByIngestKey(local.ingest_key!))?.id, local.id);
    assert.equal(await store.getAccountByIngestKey(""), null);
    assert.equal(await store.getAccountByIngestKey(oauth.api_key), null, "the read-only CLI key is not an ingest key");
    await assert.rejects(store.getValidAccessToken(local), LocalAccountError);
    await assert.rejects(store.forceRefreshToken(local), LocalAccountError);
    assert.deepEqual(await store.listAccountIds("oauth"), [oauth.id]);
    assert.deepEqual(new Set(await store.listAccountIds()), new Set([oauth.id, local.id]));
    const old = local.ingest_key!;
    const fresh = await store.rotateIngestKey(local.id);
    assert.notEqual(fresh, old);
    assert.equal(await store.getAccountByIngestKey(old), null);
    assert.equal((await store.getAccountByIngestKey(fresh))?.id, local.id);
    assert.ok(await store.rotateIngestKey(oauth.id), "oauth accounts never get one");
    assert.equal((await store.getAccount(oauth.id))?.ingest_key, null);
    await store.setWindowSchedule(local.id, 12);
    assert.equal(await store.dueWindowPing(new Date(2026, 11, 3, 12, 0)), null, "no server-side window pings for local accounts");
  } finally {
    await store.close();
  }
});

test("an account row inserted directly (legacy migration path) is readable and keeps working", async () => {
  const connUrl = await newDatabaseUrl();
  // Open a store once to create the schema, then insert a bare account row the
  // way an older schema version would have left it.
  const first = new Store("t.db", { encryptionKey: randomBytes(32), connectionString: connUrl });
  await first.close();
  await sql(
    connUrl,
    "INSERT INTO accounts (id, access_token, refresh_token, api_key, created_at) VALUES ($1, $2, $3, $4, $5)",
    ["legacy", "x", "y", "k", new Date().toISOString()]
  );
  const reopened = new Store("t.db", { encryptionKey: randomBytes(32), connectionString: connUrl });
  try {
    assert.equal((await reopened.listAccountIds("oauth")).includes("legacy"), true);
    const local = await reopened.createLocalAccount(null);
    assert.equal((await reopened.getAccountByIngestKey(local.ingest_key!))?.id, local.id);
  } finally {
    await reopened.close();
  }
});
