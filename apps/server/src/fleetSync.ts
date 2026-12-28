/**
 * Fleet sync (resale accounts): limitly stays the SOLE refresher of these OAuth
 * accounts, and pushes each fresh access token to the claude-fleet gateway so the
 * fleet can serve them as never-refreshed "setup token" accounts behind app keys.
 *
 * Env:
 *   FLEET_URL            e.g. https://fleet.bluereplies.com
 *   FLEET_ADMIN_PASSWORD admin password of that fleet
 *   FLEET_SYNC_MAP       comma-separated limitlyAccountId=fleetAccountId pairs
 *
 * Only the accounts listed in FLEET_SYNC_MAP are pushed. The fleet never
 * refreshes them (replace-token with an oat01 access token makes the row a
 * setup_token account), so there is exactly one owner of each refresh chain:
 * limitly.
 */
import type { Store } from "@claude-usage/core";

const FLEET_URL = (process.env.FLEET_URL || "").replace(/\/+$/, "");
const FLEET_PASSWORD = process.env.FLEET_ADMIN_PASSWORD || "";
const SYNC_MAP = new Map<string, string>(
  (process.env.FLEET_SYNC_MAP || "")
    .split(",")
    .map((s) => s.trim().split("=").map((x) => x.trim()) as [string, string])
    .filter(([k, v]) => k && v)
);

/** last access token successfully pushed per limitly account id */
const pushed = new Map<string, string>();
let cookie: string | null = null;

export function fleetSyncEnabled(): boolean {
  return Boolean(FLEET_URL && FLEET_PASSWORD && SYNC_MAP.size);
}

async function login(): Promise<string | null> {
  try {
    const res = await fetch(`${FLEET_URL}/admin/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: FLEET_PASSWORD }),
      signal: AbortSignal.timeout(15_000),
    });
    const setCookie = res.headers.get("set-cookie") || "";
    const m = setCookie.match(/fleet_sess=([^;]+)/);
    return res.ok && m ? `fleet_sess=${m[1]}` : null;
  } catch {
    return null;
  }
}

async function post(path: string, body: unknown): Promise<Response> {
  const doFetch = (ck: string) =>
    fetch(`${FLEET_URL}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: ck },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
  if (!cookie) cookie = await login();
  if (!cookie) throw new Error("fleet login failed");
  let res = await doFetch(cookie);
  if (res.status === 401) {
    cookie = await login();
    if (!cookie) throw new Error("fleet re-login failed");
    res = await doFetch(cookie);
  }
  return res;
}

/** Push the account's current access token to its fleet row, if it changed. */
export async function syncAccountToFleet(store: Store, accountId: string): Promise<void> {
  const fleetId = SYNC_MAP.get(accountId);
  if (!fleetId || !fleetSyncEnabled()) return;
  const account = await store.getAccount(accountId);
  if (!account?.access_token) return;
  if (pushed.get(accountId) === account.access_token) return; // nothing new
  try {
    const res = await post(`/api/accounts/${fleetId}/replace-token`, { access_token: account.access_token });
    if (res.ok) {
      pushed.set(accountId, account.access_token);
      console.log(`[fleet-sync] ${accountId} -> ${fleetId}: token updated`);
    } else {
      const text = await res.text().catch(() => "");
      console.error(`[fleet-sync] ${accountId} -> ${fleetId}: ${res.status} ${text.slice(0, 160)}`);
    }
  } catch (err) {
    console.error(`[fleet-sync] ${accountId}: ${String(err).slice(0, 160)}`);
  }
}
