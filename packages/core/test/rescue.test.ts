import { test } from "node:test";
import assert from "node:assert/strict";
import { rescueMessages, fallbackModels } from "../src/rescue.js";
import type { FetchLike } from "../src/types.js";

function mockFetch(sequence: Array<{ status: number; body?: unknown }>): { fetchImpl: FetchLike; calls: Array<Record<string, unknown>> } {
  const calls: Array<Record<string, unknown>> = [];
  let i = 0;
  const fetchImpl: FetchLike = async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    calls.push(body);
    const step = sequence[Math.min(i++, sequence.length - 1)];
    return new Response(JSON.stringify(step.body ?? { ok: true }), { status: step.status });
  };
  return { fetchImpl, calls };
}

test("fallbackModels downshifts opus → sonnet → haiku", () => {
  assert.deepEqual(fallbackModels("claude-opus-5-5"), ["claude-opus-5-5", "claude-sonnet-4-6", "claude-haiku-4-5"]);
  assert.deepEqual(fallbackModels("claude-sonnet-4-6"), ["claude-sonnet-4-6", "claude-haiku-4-5"]);
  assert.deepEqual(fallbackModels("claude-haiku-4-5"), ["claude-haiku-4-5"]);
});

test("429 then success on same model = rescued", async () => {
  const { fetchImpl, calls } = mockFetch([
    { status: 429, body: { error: { type: "rate_limit_error" } } },
    { status: 200, body: { content: [] } },
  ]);
  const r = await rescueMessages({ access_token: "t", body: { model: "claude-sonnet-4-6", messages: [] }, fetchImpl });
  assert.equal(r.ok, true);
  assert.equal(r.rescued, true);
  assert.equal(r.attempts.length, 2);
  assert.equal(calls.length, 2);
});

test("exhausted opus bucket downshifts to sonnet and succeeds", async () => {
  const { fetchImpl, calls } = mockFetch([
    { status: 429, body: { error: { type: "rate_limit_error" } } },
    { status: 529, body: { error: { type: "overloaded_error" } } },
    { status: 200, body: { content: [] } },
  ]);
  const r = await rescueMessages({ access_token: "t", body: { model: "claude-opus-5-5", messages: [] }, fetchImpl });
  assert.equal(r.rescued, true);
  assert.equal(r.modelServed, "claude-sonnet-4-6");
  // Opus tried twice (429, 529), then sonnet succeeds on its first try.
  assert.deepEqual(calls.map((c) => c.model), ["claude-opus-5-5", "claude-opus-5-5", "claude-sonnet-4-6"]);
});

test("non-retryable 400 is final (no pointless retries)", async () => {
  const { fetchImpl, calls } = mockFetch([{ status: 400, body: { error: { type: "invalid_request_error" } } }]);
  const r = await rescueMessages({ access_token: "t", body: { model: "claude-opus-5-5", messages: [] }, fetchImpl });
  assert.equal(r.ok, false);
  assert.equal(r.rescued, false);
  assert.equal(calls.length, 1);
});

test("all models refused → ok:false, rescued:false, attempts logged", async () => {
  const { fetchImpl } = mockFetch([{ status: 429, body: { error: { type: "rate_limit_error" } } }]);
  const r = await rescueMessages({ access_token: "t", body: { model: "claude-opus-5-5", messages: [] }, fetchImpl });
  assert.equal(r.ok, false);
  assert.equal(r.attempts.length, 6); // 2 tries per model in the 3-model chain
});
