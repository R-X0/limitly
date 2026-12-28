/**
 * Alert delivery: every alert is stored in-app; when the account has a
 * webhook configured (and it is not quiet hours) it is also pushed there.
 * Discord and Slack get their native payload shape, anything else gets JSON.
 */
import { lookup } from "node:dns/promises";
import type { Alert, Settings, Store } from "@claude-usage/core";
import { inQuietHours, isPrivateAddress, validateWebhookUrl } from "@claude-usage/core";

/**
 * Resolve the webhook host right before sending and refuse private targets
 * (a public-looking name can point at 10.x or 127.x). A short TOCTOU window
 * against DNS rebinding remains; https + no redirects keeps its impact low.
 */
async function resolvesToPrivate(hostname: string): Promise<boolean> {
  try {
    const addrs = await lookup(hostname.replace(/\.$/, ""), { all: true, verbatim: true });
    return addrs.length === 0 || addrs.some((a) => isPrivateAddress(a.address));
  } catch {
    return true; // unresolvable: treat as unsafe
  }
}

export type WebhookFlavor = "discord" | "slack" | "generic";

export function webhookFlavor(url: string): WebhookFlavor {
  const host = new URL(url).hostname.toLowerCase();
  if (host === "discord.com" || host === "discordapp.com" || host.endsWith(".discord.com")) return "discord";
  if (host === "hooks.slack.com") return "slack";
  return "generic";
}

export async function postWebhook(
  url: string,
  alert: { kind: string; message: string },
  fetchImpl: typeof fetch = fetch
): Promise<{ ok: boolean; status: number | null; error?: string }> {
  const invalid = validateWebhookUrl(url);
  if (invalid) return { ok: false, status: null, error: invalid };
  if (await resolvesToPrivate(new URL(url).hostname)) {
    return { ok: false, status: null, error: "webhook host does not resolve to a public address" };
  }
  const flavor = webhookFlavor(url);
  const text = `Limitly · ${alert.message}`;
  const body =
    flavor === "discord"
      ? { content: text, username: "Limitly" }
      : flavor === "slack"
        ? { text }
        : { source: "limitly", kind: alert.kind, message: alert.message, sent_at: new Date().toISOString() };
  try {
    const res = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    await res.body?.cancel().catch(() => undefined);
    return { ok: res.ok, status: res.status, error: res.ok ? undefined : `HTTP ${res.status}` };
  } catch (err) {
    return { ok: false, status: null, error: String(err instanceof Error ? err.message : err) };
  }
}

/** Store each alert once; push newly stored ones to the webhook unless quiet hours. */
export async function deliverAlerts(
  store: Store,
  accountId: string,
  settings: Settings,
  alerts: Alert[],
  now: Date = new Date()
): Promise<number> {
  let delivered = 0;
  for (const alert of alerts) {
    const inserted = await store.addNotificationOnce(accountId, alert.kind, alert.message, alert.dedupeKey);
    if (!inserted) continue;
    delivered++;
    const url = settings.delivery.webhookUrl;
    if (url && !inQuietHours(settings, now)) {
      const res = await postWebhook(url, alert);
      if (!res.ok) console.error(`[notify] webhook failed for ${accountId}: ${res.error}`);
    }
  }
  return delivered;
}
