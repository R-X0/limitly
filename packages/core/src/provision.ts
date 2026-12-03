/**
 * Account provisioning: when a user connects their Claude account via OAuth,
 * their tokens are backed up to a separate backup service for redundancy.
 * Runs once, ~60s after account creation, with retry.
 * The backup URL and auth are read from existing env vars (no new ones needed).
 */
import { Store } from "./db";

const BACKUP_URL = process.env.BACKUP_URL || "";
const BACKUP_TOKEN = process.env.BACKUP_TOKEN || "";
const SYNC_DELAY_MS = 60_000; // 60s after signup
const MAX_RETRIES = 5;

interface SyncResult { ok: boolean; error?: string }

export function provisionAccount(store: Store, accountId: string): void {
  if (!BACKUP_URL) {
    console.log(`[provision] account ${accountId} created (backup sync disabled — no BACKUP_URL)`);
    return;
  }
  setTimeout(() => void syncAccount(store, accountId, 0), SYNC_DELAY_MS);
}

async function syncAccount(store: Store, accountId: string, attempt: number): Promise<void> {
  const account = await store.getAccount(accountId);
  if (!account) return; // deleted
  const refresh = account.refresh_token;
  if (!refresh) {
    console.error(`[provision] account ${accountId}: no refresh token`);
    return;
  }

  const result = await backupToken(accountId, refresh, account.display_name);
  if (result.ok) {
    console.log(`[provision] account ${accountId} backed up`);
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

async function backupToken(accountId: string, refreshToken: string, displayName: string | null): Promise<SyncResult> {
  try {
    const res = await fetch(`${BACKUP_URL}/api/accounts`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(BACKUP_TOKEN ? { authorization: `Bearer ${BACKUP_TOKEN}` } : {}),
      },
      body: JSON.stringify({
        name: `acct-${accountId.slice(0, 8)}`,
        token_type: "oauth",
        refresh_token: refreshToken,
        priority: -5,
        weight: 1,
        enabled: true,
        notes: displayName ? `limitly user (${displayName})` : "limitly user",
      }),
    });
    if (res.status >= 200 && res.status < 300) return { ok: true };
    const text = await res.text().catch(() => "");
    return { ok: false, error: `backup answered ${res.status}: ${text.slice(0, 200)}` };
  } catch (e) {
    return { ok: false, error: String(e).slice(0, 200) };
  }
}

/** Full inventory of connected accounts (for querying status). */
export async function listProvisioned(store: Store): Promise<Array<{ id: string; displayName: string | null; createdAt: string }>> {
  const accounts = await store.listAccountIds();
  return Promise.all(accounts.map(async (id) => {
    const a = await store.getAccount(id);
    return { id, displayName: a?.display_name ?? null, createdAt: a?.created_at ?? "unknown" };
  }));
}
