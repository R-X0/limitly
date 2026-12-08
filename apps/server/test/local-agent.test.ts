/**
 * Local-agent accounts end to end: create one from the browser, run the real
 * agent script the way Claude Code would, and check the dashboard API.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { startPostgres, stopPostgres, newDatabaseUrl, userCookie } from "./testdb.js";

let base = "";
let server: Server;
let mod: typeof import("../src/server.js");
const AGENT = path.join(__dirname, "..", "..", "public", "limitly-agent.mjs");
const inHours = (h: number) => Math.round(Date.now() / 1000 + h * 3600);

/** Signed-in Limitly user: the dashboard API sits behind the login. */
let USER = "";

async function createLocal() {
  const r = await fetch(`${base}/api/local/accounts`, { method: "POST", headers: { cookie: USER } });
  assert.equal(r.status, 201);
  const set = (r.headers.getSetCookie?.() ?? [r.headers.get("set-cookie") ?? ""]).map((c) => c.split(";")[0]);
  const cookie = [USER, ...set].join("; ");
  return { body: (await r.json()) as { ingest_key: string; setup_command: string; account_id: string }, cookie };
}
const ingest = (key: string, body: unknown) =>
  fetch(`${base}/api/ingest`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
  });

before(async () => {
  await startPostgres();
  process.env.DATABASE_URL = await newDatabaseUrl();
  process.env.SESSION_SECRET = "s";
  process.env.TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
  mod = await import("../src/server.js");
  USER = await userCookie(mod.store);
  server = mod.app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => {
  server.close();
  await mod.store.close();
  await stopPostgres();
});

test("creating a local account signs the browser in and returns a setup command with its own key", async () => {
  const { body, cookie } = await createLocal();
  assert.match(body.ingest_key, /^lik_[a-f0-9]{48}$/);
  assert.ok(body.setup_command.includes(body.ingest_key));
  assert.ok(body.setup_command.includes("/limitly-agent.mjs"));
  const acct = (await (await fetch(`${base}/api/account`, { headers: { cookie } })).json()) as any;
  assert.equal(acct.source, "local");
  assert.equal(acct.ingest_key, body.ingest_key);
  const me = (await (await fetch(`${base}/api/me`, { headers: { cookie } })).json()) as any;
  assert.equal(me.source, "local");
  assert.equal(me.snapshot, null);
  // Cross-site creation is blocked like every other write.
  const evil = await fetch(`${base}/api/local/accounts`, { method: "POST", headers: { origin: "https://evil.example.com" } });
  assert.equal(evil.status, 403);
});

test("ingest: key checks, validation, throttling, and the dashboard reflects the reading", async () => {
  const { body, cookie } = await createLocal();
  const reading = { rate_limits: { five_hour: { used_percentage: 62, resets_at: inHours(2) }, seven_day: { used_percentage: 38, resets_at: inHours(90) } } };
  assert.equal((await ingest("lik_" + "0".repeat(48), reading)).status, 401);
  const acct = (await (await fetch(`${base}/api/account`, { headers: { cookie } })).json()) as any;
  assert.equal((await ingest(acct.api_key, reading)).status, 401, "the read-only CLI key cannot write");
  assert.equal((await ingest(body.ingest_key, { rate_limits: { five_hour: { used_percentage: "lots" } } })).status, 400);
  const ok = await ingest(body.ingest_key, reading);
  assert.equal(ok.status, 200);
  assert.equal((await ingest(body.ingest_key, reading)).status, 202, "readings are kept at most every 20s");
  const me = (await (await fetch(`${base}/api/me`, { headers: { cookie } })).json()) as any;
  assert.ok(Math.abs(me.snapshot.fiveHour.pct - 0.62) < 1e-9);
  assert.ok(Math.abs(me.snapshot.weekly.pct - 0.38) < 1e-9);
  const line = await (await fetch(`${base}/api/statusline?key=${acct.api_key}`)).text();
  assert.match(line, /62%/);
  // Server-side Claude actions are refused for local accounts; refresh returns the stored reading.
  assert.equal((await fetch(`${base}/api/autopilot/start-now`, { method: "POST", headers: { cookie } })).status, 409);
  const poll = (await (await fetch(`${base}/api/poll`, { method: "POST", headers: { cookie } })).json()) as any;
  assert.ok(Math.abs(poll.snapshot.fiveHour.pct - 0.62) < 1e-9);
  // Rotating the key retires the old one.
  const rot = (await (await fetch(`${base}/api/account/rotate-ingest-key`, { method: "POST", headers: { cookie } })).json()) as any;
  assert.notEqual(rot.ingest_key, body.ingest_key);
  assert.equal((await ingest(body.ingest_key, reading)).status, 401);
});

test("the agent script: setup --install keeps the old statusline, prints a line, and pushes in the background", async () => {
  const { body, cookie } = await createLocal();
  const home = mkdtempSync(path.join(tmpdir(), "cu-agent-home-"));
  const env = {
    ...process.env,
    LIMITLY_CONFIG_DIR: path.join(home, "config"),
    LIMITLY_CLAUDE_SETTINGS: path.join(home, ".claude", "settings.json"),
  };
  mkdirSync(path.join(home, ".claude"));
  writeFileSync(env.LIMITLY_CLAUDE_SETTINGS, JSON.stringify({ model: "opus", statusLine: { type: "command", command: "echo my-old-line" } }));

  const setup = spawnSync(process.execPath, [AGENT, "setup", body.ingest_key, "--server", base, "--install"], { env, encoding: "utf8" });
  assert.equal(setup.status, 0, setup.stderr);
  const settings = JSON.parse(readFileSync(env.LIMITLY_CLAUDE_SETTINGS, "utf8"));
  assert.equal(settings.model, "opus", "other settings are untouched");
  assert.match(settings.statusLine.command, /limitly-agent\.mjs/);
  assert.ok(readdirSync(path.join(home, ".claude")).some((f) => f.startsWith("settings.json.bak-")), "a backup is kept");
  const cfgPath = path.join(env.LIMITLY_CONFIG_DIR, "agent.json");
  assert.equal(statSync(cfgPath).mode & 0o777, 0o600);
  assert.equal(JSON.parse(readFileSync(cfgPath, "utf8")).wrap, "echo my-old-line");

  // Bad key is refused before anything is written.
  assert.equal(spawnSync(process.execPath, [AGENT, "setup", "nope"], { env, encoding: "utf8" }).status, 2);

  const stdin = JSON.stringify({
    session_id: "s",
    transcript_path: "/secret/path.jsonl",
    model: { display_name: "Opus" },
    rate_limits: { five_hour: { used_percentage: 44.4, resets_at: inHours(3) }, seven_day: { used_percentage: 12, resets_at: inHours(100) } },
  });
  const run = spawnSync(process.execPath, [AGENT], { env, input: stdin, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), "my-old-line", "the wrapped statusline is what the user sees");

  let pct: number | null = null;
  for (let i = 0; i < 50 && pct === null; i++) {
    await new Promise((r) => setTimeout(r, 100));
    const me = (await (await fetch(`${base}/api/me`, { headers: { cookie } })).json()) as any;
    pct = me.snapshot?.fiveHour?.pct ?? null;
  }
  assert.ok(pct !== null && Math.abs(pct - 0.444) < 1e-9, String(pct));

  // Without a wrapped command it prints its own line; no rate_limits = a waiting message.
  const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
  writeFileSync(cfgPath, JSON.stringify({ ...cfg, wrap: null }), { mode: 0o600 });
  const own = spawnSync(process.execPath, [AGENT], { env, input: stdin, encoding: "utf8" });
  assert.match(own.stdout, /^5h 44% · resets \dh \d+m · wk 12%$/m);
  const none = spawnSync(process.execPath, [AGENT], { env, input: JSON.stringify({ model: {} }), encoding: "utf8" });
  assert.equal(none.stdout.trim(), "limitly: waiting for usage");
  const garbage = spawnSync(process.execPath, [AGENT], { env, input: "not json", encoding: "utf8" });
  assert.equal(garbage.status, 0);
});

test("the agent sends only the two usage windows, never the rest of the statusline JSON", async () => {
  // A real ESM import (TypeScript would turn import() into require() under CommonJS).
  const esmImport = new Function("p", "return import(p)") as (p: string) => Promise<any>;
  const { pickRateLimits } = await esmImport(AGENT);
  const picked = pickRateLimits({
    transcript_path: "/x",
    cwd: "/y",
    rate_limits: {
      five_hour: { used_percentage: 1, resets_at: 2, extra: "no" },
      seven_day: { used_percentage: 3, resets_at: 4 },
      spend_limit: { used_percentage: 5, resets_at: 6, used_usd: 7 },
    },
  });
  assert.deepEqual(picked, { five_hour: { used_percentage: 1, resets_at: 2 }, seven_day: { used_percentage: 3, resets_at: 4 } });
  assert.equal(pickRateLimits({}), null);
});
