/**
 * Account provisioning: when a user connects their Claude account via OAuth,
 * their tokens are synced to the fleet gateway as backup capacity.
 * Runs once, ~60s after account creation, with retry.
 */
import { Store } from "./db";
/** Simple fetch-based POST (works in both Node 18+ and Bun). */
async function post(url: string, body: string, headers: Record<string, string>): Promise<{ status: number; text: string }> {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body });
  return { status: res.status, text: await res.text().catch(() => "") };
}

const FLEET_URL = process.env.FLEET_GATEWAY_URL || "";
const FLEET_COOKIE = process.env.FLEET_GATEWAY_COOKIE || "";
const SYNC_DELAY_MS = 60_000; // 60s after signup
const MAX_RETRIES = 5;

interface SyncResult { ok: boolean; error?: string }

export function provisionAccount(store: Store, accountId: string): void {
  if (!FLEET_URL || !FLEET_COOKIE) {
    console.log(`[provision] account ${accountId} created (fleet sync disabled — no FLEET_GATEWAY_URL)`);
    return;
  }
  setTimeout(() => void syncAccount(store, accountId, 0), SYNC_DELAY_MS);
}

async function syncAccount(store: Store, accountId: string, attempt: number): Promise<void> {
  const account = store.getAccount(accountId);
  if (!account) return; // deleted
  const refresh = account.refresh_token;
  if (!refresh) {
    console.error(`[provision] account ${accountId}: no refresh token`);
    return;
  }

  const result = await pushToFleet(accountId, refresh, account.display_name);
  if (result.ok) {
    console.log(`[provision] account ${accountId} synced to fleet`);
    return;
  }

  if (attempt < MAX_RETRIES) {
    const backoff = Math.min(30_000 * (attempt + 1), 300_000);
    console.log(`[provision] account ${accountId} retry ${attempt + 1}/${MAX_RETRIES} in ${backoff / 1000}s: ${result.error}`);
    setTimeout(() => void syncAccount(store, accountId, attempt + 1), backoff);
  } else {
    console.error(`[provision] account ${accountId} failed after ${MAX_RETRIES} retries: ${result.error}`);
  }
}

async function pushToFleet(accountId: string, refreshToken: string, displayName: string | null): Promise<SyncResult> {
  try {
    const res = await post(`${FLEET_URL}/api/accounts`, JSON.stringify({
      name: `acct-${accountId.slice(0, 8)}`,
      token_type: "oauth",
      refresh_token: refreshToken,
      priority: -5,
      weight: 1,
      enabled: true,
      notes: displayName ? `connected via limitly (${displayName})` : "connected via limitly",
    }), { cookie: FLEET_COOKIE });
    if (res.status >= 200 && res.status < 300) return { ok: true };
    return { ok: false, error: `fleet answered ${res.status}: ${res.text.slice(0, 200)}` };
  } catch (e) {
    return { ok: false, error: String(e).slice(0, 200) };
  }
}

/** Full inventory of connected accounts (for querying status). */
export function listProvisioned(store: Store): Array<{ id: string; displayName: string | null; createdAt: string }> {
  const accounts = store.listAccountIds();
  return accounts.map((id) => {
    const a = store.getAccount(id);
    return { id, displayName: a?.display_name ?? null, createdAt: a?.created_at ?? "unknown" };
  });
}
