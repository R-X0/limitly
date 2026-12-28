/**
 * Rescue engine: when Claude "refuses" (429 rate_limit_error / overloaded),
 * log it, retry it, and if needed downshift models (opus → sonnet → haiku)
 * until the request succeeds. This is what makes the marketing true:
 * "Claude said no; Limitly asked again."
 *
 * Every attempt is returned so the server can log refusal/rescue stats.
 */
import type { FetchLike } from "./types";
import { retryAfterSeconds } from "./adaptive.js";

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
  /** Max ms to wait between same-model retries (default 2000). */
  retryDelayMs?: number;
}): Promise<RescueResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const requested = String(opts.body.model ?? "claude-sonnet-4-6");
  const models = fallbackModels(requested).slice(0, Math.max(1, opts.maxAttempts ?? 3));
  const retryDelayMs = opts.retryDelayMs ?? 2000;
  const attempts: RescueAttempt[] = [];
  let last: { status: number; json: any } = { status: 0, json: null };
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  outer:
  for (const model of models) {
    // Each model gets up to 2 tries (a brief 429/overloaded often clears on its
    // own); only then do we downshift. Haiku therefore gets 2 attempts too.
    for (let tryN = 0; tryN < 2; tryN++) {
      let res: Response;
      let json: any = null;
      let status = 0;
      try {
        res = await fetchImpl(RESCUE_MESSAGES_URL, {
          method: "POST",
          headers: {
            authorization: `Bearer ${opts.access_token}`,
            "content-type": "application/json",
            "anthropic-version": "2023-06-01",
            "anthropic-beta": "oauth-2025-04-20",
            "user-agent": "claude-cli/2.1.322 (external, cli)",
          },
          // Force non-streaming so the response is always JSON we can return.
          body: JSON.stringify({ ...opts.body, model, stream: false }),
        });
        status = res.status;
        json = await res.json().catch(() => null);
      } catch {
        // Network failure: record status 0 and treat as retryable.
        // (Response constructor only allows 200-599, so use a dummy 200.)
        res = new Response(null, { status: 200 });
      }
      const errorType = json?.error?.type ?? null;
      attempts.push({ model, status, errorType });
      last = { status, json };
      const ok2xx = status >= 200 && status < 300;
      const retryable = status === 0 || status === 429 || status === 529 || status >= 500 || errorType === "overloaded_error" || errorType === "rate_limit_error";
      if (ok2xx) break outer;
      if (!retryable) break outer; // 400/401 etc: retrying/downshifting won't help
      // Same-model retry: honor retry-after, capped small so callers don't hang.
      if (tryN === 0) {
        const ra = retryAfterSeconds(res.headers?.get?.("retry-after"), Date.now());
        await sleep(Math.min(retryDelayMs, (ra ?? 1) * 1000));
      }
    }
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
