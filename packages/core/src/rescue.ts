/**
 * Rescue engine: when Claude "refuses" (429 rate_limit_error / overloaded),
 * log it, retry it, and if needed downshift models (opus → sonnet → haiku)
 * until the request succeeds. This is what makes the marketing true:
 * "Claude said no; Limitly asked again."
 *
 * Every attempt is returned so the server can log refusal/rescue stats.
 */
import type { FetchLike } from "./types";

export const RESCUE_MESSAGES_URL = "https://api.anthropic.com/v1/messages";

/** Downshift order used when the requested model's bucket is exhausted. */
export function fallbackModels(requested: string): string[] {
  const chain = [requested];
  const r = requested.toLowerCase();
  if (!r.includes("sonnet") && !r.includes("haiku")) chain.push("claude-sonnet-4-6");
  if (!r.includes("haiku")) chain.push("claude-haiku-4-5");
  return [...new Set(chain)];
}

export interface RescueAttempt {
  model: string;
  status: number;
  errorType: string | null;
}

export interface RescueResult {
  ok: boolean;
  status: number;
  body: unknown;
  attempts: RescueAttempt[];
  /** True when at least one attempt failed before the final success. */
  rescued: boolean;
  modelServed: string;
}

export async function rescueMessages(opts: {
  access_token: string;
  /** Anthropic Messages API request body (model, messages, max_tokens, ...). */
  body: Record<string, unknown>;
  fetchImpl?: FetchLike;
  /** Max attempts across the fallback chain (default: whole chain). */
  maxAttempts?: number;
}): Promise<RescueResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const requested = String(opts.body.model ?? "claude-sonnet-4-6");
  const models = fallbackModels(requested).slice(0, opts.maxAttempts ?? 3);
  const attempts: RescueAttempt[] = [];
  let last: { status: number; json: any } = { status: 0, json: null };

  for (const model of models) {
    const res = await fetchImpl(RESCUE_MESSAGES_URL, {
      method: "POST",
      headers: {
        authorization: `Bearer ${opts.access_token}`,
        "content-type": "application/json",
        "anthropic-beta": "oauth-2025-04-20",
        "user-agent": "claude-cli/2.1.322 (external, cli)",
      },
      body: JSON.stringify({ ...opts.body, model }),
    });
    const json = (await res.json().catch(() => null)) as any;
    const errorType = json?.error?.type ?? null;
    attempts.push({ model, status: res.status, errorType });
    last = { status: res.status, json };
    // Retry only on "refusals": rate limit, overloaded, 529. Anything else
    // (400 bad request, 401 auth) is final — retrying won't help.
    const retryable = res.status === 429 || res.status === 529 || errorType === "overloaded_error" || errorType === "rate_limit_error";
    if (res.ok || !retryable) break;
  }

  const ok = last.status >= 200 && last.status < 300;
  return {
    ok,
    status: last.status,
    body: last.json,
    attempts,
    rescued: ok && attempts.length > 1,
    modelServed: attempts[attempts.length - 1].model,
  };
}
