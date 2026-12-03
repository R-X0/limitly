#!/usr/bin/env node
/**
 * Limitly local agent: a Claude Code statusLine command.
 *
 * Claude Code passes the statusline script a JSON object on stdin that already
 * contains your plan's usage (`rate_limits.five_hour` / `rate_limits.seven_day`:
 * percent used and reset time). This script prints a one-line statusline and,
 * at most once a minute, sends ONLY those numbers to your Limitly dashboard.
 *
 * It never reads, stores or sends your Claude login, tokens, prompts or code.
 * Docs for the stdin format: https://code.claude.com/docs/en/statusline
 *
 *   node limitly-agent.mjs setup <ingest-key> [--server URL] [--install]
 *   node limitly-agent.mjs            (statusline mode: reads stdin JSON)
 *   node limitly-agent.mjs status
 *
 * Node 18+, no dependencies.
 */
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const CONFIG_DIR = process.env.LIMITLY_CONFIG_DIR || join(homedir(), ".config", "limitly");
const CONFIG = join(CONFIG_DIR, "agent.json");
const STATE = join(CONFIG_DIR, "agent-state.json");
const CLAUDE_SETTINGS = process.env.LIMITLY_CLAUDE_SETTINGS || join(homedir(), ".claude", "settings.json");
const PUSH_EVERY_MS = 60_000;
const PUSH_ON_CHANGE_MS = 20_000;

const readJson = (p, fallback) => {
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return fallback;
  }
};
const writePrivate = (p, data) => {
  mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
  const tmp = `${p}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, p);
  chmodSync(p, 0o600);
};
const readStdin = () =>
  new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve("");
    let buf = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => (buf += c));
    process.stdin.on("end", () => resolve(buf));
    process.stdin.on("error", () => resolve(buf));
  });

function fmtLeft(resetsAtSec, nowMs) {
  const mins = Math.round((resetsAtSec * 1000 - nowMs) / 60000);
  if (!(mins > 0)) return "now";
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

/** "5h 23% · resets 2h 14m · wk 41%" from rate_limits, or "" when there is none. */
export function formatLine(rl, nowMs = Date.now()) {
  if (!rl || typeof rl !== "object") return "";
  const parts = [];
  const five = rl.five_hour;
  if (five && typeof five.used_percentage === "number") {
    parts.push(`5h ${Math.round(five.used_percentage)}%`);
    if (typeof five.resets_at === "number") parts.push(`resets ${fmtLeft(five.resets_at, nowMs)}`);
  }
  const week = rl.seven_day;
  if (week && typeof week.used_percentage === "number") parts.push(`wk ${Math.round(week.used_percentage)}%`);
  return parts.join(" · ");
}

/** Only the two usage windows, nothing else from the statusline JSON. */
export function pickRateLimits(input) {
  const rl = input && typeof input === "object" ? input.rate_limits : null;
  if (!rl || typeof rl !== "object") return null;
  const pick = (w) =>
    w && typeof w.used_percentage === "number" && typeof w.resets_at === "number"
      ? { used_percentage: w.used_percentage, resets_at: w.resets_at }
      : undefined;
  const out = {};
  const five = pick(rl.five_hour);
  const week = pick(rl.seven_day);
  if (five) out.five_hour = five;
  if (week) out.seven_day = week;
  return five || week ? out : null;
}

function shouldPush(rl, state, nowMs) {
  const since = nowMs - (state.lastPushAt || 0);
  if (since >= PUSH_EVERY_MS) return true;
  return since >= PUSH_ON_CHANGE_MS && JSON.stringify(rl) !== JSON.stringify(state.lastSent || null);
}

/** Send in a detached child so the statusline never waits on the network. */
function pushInBackground(rl) {
  try {
    const child = spawn(process.execPath, [SELF, "push"], { detached: true, stdio: ["pipe", "ignore", "ignore"] });
    child.stdin.end(JSON.stringify({ rate_limits: rl }));
    child.unref();
  } catch {
    /* never break the statusline */
  }
}

async function statusline() {
  const raw = await readStdin();
  let input = null;
  try {
    input = raw ? JSON.parse(raw) : null;
  } catch {
    input = null;
  }
  const cfg = readJson(CONFIG, null);
  const rl = pickRateLimits(input);
  const now = Date.now();
  if (cfg && cfg.key && rl) {
    const state = readJson(STATE, {});
    if (shouldPush(rl, state, now)) {
      writePrivate(STATE, { ...state, lastPushAt: now, lastSent: rl });
      pushInBackground(rl);
    }
  }
  // Keep the user's previous statusline, if setup wrapped one.
  if (cfg && cfg.wrap) {
    const r = spawnSync(cfg.wrap, { shell: true, input: raw, encoding: "utf8", timeout: 3000 });
    const out = (r.stdout || "").replace(/\n+$/, "");
    if (out) {
      process.stdout.write(out + "\n");
      return;
    }
  }
  const line = formatLine(input && input.rate_limits, now);
  process.stdout.write((line || "limitly: waiting for usage") + "\n");
}

async function push() {
  const cfg = readJson(CONFIG, null);
  if (!cfg || !cfg.key) return;
  const body = await readStdin();
  const state = readJson(STATE, {});
  let result;
  try {
    const r = await fetch(`${cfg.server.replace(/\/+$/, "")}/api/ingest`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${cfg.key}` },
      body,
      signal: AbortSignal.timeout(8000),
    });
    result = { at: new Date().toISOString(), status: r.status, ok: r.ok };
  } catch (err) {
    result = { at: new Date().toISOString(), status: 0, ok: false, error: String(err && err.message ? err.message : err) };
  }
  writePrivate(STATE, { ...readJson(STATE, state), lastResult: result });
}

function setup(args) {
  const key = args[0];
  if (!key || !/^lik_[a-f0-9]{48}$/.test(key)) {
    console.error("Usage: node limitly-agent.mjs setup <ingest-key> [--server URL] [--install]");
    console.error("Your ingest key starts with lik_ and is shown in Limitly under Settings, CLI & statusline.");
    process.exit(2);
  }
  const si = args.indexOf("--server");
  const server = si >= 0 && args[si + 1] ? args[si + 1] : "https://limitly.io";
  if (!/^https?:\/\//.test(server)) {
    console.error("--server must be an http(s) URL");
    process.exit(2);
  }
  const prev = readJson(CONFIG, {});
  const cfg = { server, key, wrap: prev.wrap || null };
  const command = `node "${SELF}"`;

  if (args.includes("--install")) {
    const settings = readJson(CLAUDE_SETTINGS, {});
    const current = settings.statusLine && settings.statusLine.command;
    if (current && !current.includes("limitly-agent.mjs")) cfg.wrap = current; // keep showing their statusline
    if (existsSync(CLAUDE_SETTINGS)) {
      const backup = `${CLAUDE_SETTINGS}.bak-${new Date().toISOString().replace(/[:.]/g, "-")}`;
      copyFileSync(CLAUDE_SETTINGS, backup);
      console.log(`Backed up ${CLAUDE_SETTINGS} to ${backup}`);
    }
    settings.statusLine = { ...(settings.statusLine || {}), type: "command", command };
    mkdirSync(dirname(CLAUDE_SETTINGS), { recursive: true });
    writeFileSync(CLAUDE_SETTINGS, JSON.stringify(settings, null, 2) + "\n");
    console.log(`Set Claude Code's statusLine to the Limitly agent${cfg.wrap ? " (your previous statusline still shows)" : ""}.`);
  } else {
    console.log("Add this to ~/.claude/settings.json (or rerun with --install to do it for you):");
    console.log(JSON.stringify({ statusLine: { type: "command", command } }, null, 2));
  }
  writePrivate(CONFIG, cfg);
  console.log(`Saved ${CONFIG} (readable only by you). Usage appears on your dashboard after Claude Code's next reply.`);
}

function status() {
  const cfg = readJson(CONFIG, null);
  if (!cfg) {
    console.log("Not set up. Run: node limitly-agent.mjs setup <ingest-key> --install");
    return;
  }
  const state = readJson(STATE, {});
  console.log(`server: ${cfg.server}`);
  console.log(`key:    ${cfg.key.slice(0, 8)}…`);
  console.log(`wraps:  ${cfg.wrap || "(nothing)"}`);
  console.log(`last push: ${state.lastResult ? JSON.stringify(state.lastResult) : "none yet"}`);
}

const [cmd, ...rest] = process.argv.slice(2);
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  if (cmd === "setup") setup(rest);
  else if (cmd === "push") await push();
  else if (cmd === "status") status();
  else await statusline();
}
