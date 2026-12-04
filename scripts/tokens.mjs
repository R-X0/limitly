#!/usr/bin/env node
/**
 * List connected accounts and optionally dump their decrypted OAuth tokens.
 * Usage:
 *   node scripts/tokens.mjs            # list accounts + plan/usage via Anthropic API
 *   node scripts/tokens.mjs --raw      # also print access/refresh tokens
 *   node scripts/tokens.mjs --id <id>  # only one account
 * Owner-only utility; requires DATABASE_URL and TOKEN_ENCRYPTION_KEY env.
 */
import { Client } from "pg";
import { createDecipheriv } from "node:crypto";

const DB = process.env.DATABASE_URL;
const KEY = Buffer.from(process.env.TOKEN_ENCRYPTION_KEY, "base64");
const RAW = process.argv.includes("--raw");
const idArg = (process.argv.find((a) => a === "--id") && process.argv[process.argv.indexOf("--id") + 1]) || null;

function dec(stored) {
  if (!stored || !stored.startsWith("enc:v1:")) return stored;
  const [ivB64, tagB64, ctB64] = stored.slice("enc:v1:".length).split(":");
  const d = createDecipheriv("aes-256-gcm", KEY, Buffer.from(ivB64, "base64"));
  d.setAuthTag(Buffer.from(tagB64, "base64"));
  return Buffer.concat([d.update(Buffer.from(ctB64, "base64")), d.final()]).toString("utf8");
}

async function anthropic(path, token) {
  const r = await fetch(`https://api.anthropic.com${path}`, {
    headers: { authorization: `Bearer ${token}`, "anthropic-beta": "oauth-2025-04-20" },
  });
  if (!r.ok) return { error: r.status };
  return r.json();
}

const client = new Client({ connectionString: DB });
await client.connect();
const { rows } = await client.query(
  "SELECT id, display_name, created_at, access_token, refresh_token, expires_at FROM accounts ORDER BY created_at"
);
await client.end();

for (const row of rows) {
  if (idArg && row.id !== idArg) continue;
  const access = dec(row.access_token);
  const [orgs, usage] = await Promise.all([
    anthropic("/api/oauth/organizations", access).catch((e) => ({ error: String(e) })),
    anthropic("/api/oauth/usage?cedar_ember=1&skip_spend=1", access).catch((e) => ({ error: String(e) })),
  ]);
  console.log("=".repeat(70));
  console.log("account:", row.id, "| created:", row.created_at.toISOString());
  console.log("organizations:", JSON.stringify(orgs).slice(0, 400));
  console.log("usage:", JSON.stringify(usage).slice(0, 1200));
  if (RAW) {
    console.log("access_token:", access);
    console.log("refresh_token:", dec(row.refresh_token));
    console.log("expires_at:", row.expires_at);
  }
}
