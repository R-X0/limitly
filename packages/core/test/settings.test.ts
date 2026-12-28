import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_SETTINGS,
  SettingsValidationError,
  isValidTimezone,
  mergeSettings,
  validateWebhookUrl,
  withDefaults,
} from "../src/settings.js";
import type { Settings } from "../src/settings.js";

function clone(): Settings {
  return structuredClone(DEFAULT_SETTINGS);
}

function validationErrors(fn: () => unknown): string[] {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof SettingsValidationError, `expected SettingsValidationError, got ${String(err)}`);
    return err.errors;
  }
  assert.fail("expected SettingsValidationError to be thrown");
}

test("DEFAULT_SETTINGS validates and round-trips through withDefaults", () => {
  assert.deepEqual(withDefaults(undefined), DEFAULT_SETTINGS);
  assert.deepEqual(withDefaults({}), DEFAULT_SETTINGS);
  assert.deepEqual(mergeSettings(clone(), {}), DEFAULT_SETTINGS);
});

test("withDefaults fills missing fields of an older partial document", () => {
  const s = withDefaults({ timezone: "America/New_York", workday: { startHour: 8 }, autopilot: { mode: "autopilot" } });
  assert.equal(s.timezone, "America/New_York");
  assert.equal(s.workday.startHour, 8);
  assert.equal(s.workday.endHour, 18);
  assert.deepEqual(s.workday.days, [1, 2, 3, 4, 5]);
  assert.equal(s.autopilot.mode, "autopilot");
  assert.equal(s.autopilot.keepChain, true);
  assert.deepEqual(s.alerts, DEFAULT_SETTINGS.alerts);
});

test("withDefaults drops unknown keys and falls back per field-group for invalid groups", () => {
  const s = withDefaults({
    bogus: 1,
    timezone: "Not/AZone",
    workday: { startHour: 10, endHour: 16, days: [2, 3] },
    history: { lookbackDays: 3 },
  }) as Settings & { bogus?: unknown };
  assert.equal(s.bogus, undefined);
  assert.equal(s.timezone, "UTC"); // invalid group reverted
  assert.deepEqual(s.workday, { startHour: 10, endHour: 16, days: [2, 3] }); // valid group kept
  assert.deepEqual(s.history, DEFAULT_SETTINGS.history);
});

test("withDefaults never throws, even for structurally wrong stored JSON", () => {
  for (const stored of [null, 42, "x", [], { workday: null }, { delivery: null }, { alerts: { thresholds: 50 } }]) {
    assert.doesNotThrow(() => withDefaults(stored), `withDefaults(${JSON.stringify(stored)}) threw`);
  }
});

test("mergeSettings deep-merges a partial patch without touching siblings or the input", () => {
  const current = clone();
  const next = mergeSettings(current, { workday: { startHour: 7 }, alerts: { quietHours: { enabled: true } } });
  assert.equal(next.workday.startHour, 7);
  assert.equal(next.workday.endHour, 18);
  assert.deepEqual(next.alerts.quietHours, { enabled: true, startHour: 22, endHour: 8 });
  assert.deepEqual(next.alerts.thresholds, [50, 75, 90]);
  assert.deepEqual(current, DEFAULT_SETTINGS, "input settings must not be mutated");
});

test("mergeSettings replaces arrays, then sorts and de-duplicates them", () => {
  const next = mergeSettings(clone(), { workday: { days: [5, 1, 3, 1] }, alerts: { thresholds: [90, 60, 60] } });
  assert.deepEqual(next.workday.days, [1, 3, 5]);
  assert.deepEqual(next.alerts.thresholds, [60, 90]);
});

test("mergeSettings drops unknown keys and normalizes the webhook URL", () => {
  const next = mergeSettings(clone(), { nope: true, workday: { lunch: 12 }, delivery: { webhookUrl: "  https://hooks.slack.com/services/T/B/x  " } });
  assert.equal((next as unknown as Record<string, unknown>).nope, undefined);
  assert.equal((next.workday as unknown as Record<string, unknown>).lunch, undefined);
  assert.equal(next.delivery.webhookUrl, "https://hooks.slack.com/services/T/B/x");
  assert.equal(mergeSettings(next, { delivery: { webhookUrl: "" } }).delivery.webhookUrl, null);
});

test("mergeSettings reports every problem at once", () => {
  const errors = validationErrors(() =>
    mergeSettings(clone(), {
      timezone: "Mars/Olympus",
      workday: { startHour: 18, endHour: 9 },
      autopilot: { leadMinutes: 400 },
      alerts: { thresholds: [0, 50], useItLeadMinutes: 1 },
      history: { lookbackDays: 30, retentionDays: 7 },
    })
  );
  const joined = errors.join("\n");
  for (const needle of ["timezone", "endHour must be after", "leadMinutes", "alerts.thresholds", "useItLeadMinutes", "retentionDays"]) {
    assert.match(joined, new RegExp(needle), `missing error about ${needle}`);
  }
  assert.ok(errors.length >= 6);
});

test("mergeSettings validates cross-field rules", () => {
  validationErrors(() => mergeSettings(clone(), { autopilot: { mode: "autopilot" }, workday: { days: [] } }));
  validationErrors(() => mergeSettings(clone(), { history: { lookbackDays: 90, retentionDays: 30 } }));
  // retention 0 = keep forever, allowed with any lookback
  assert.equal(mergeSettings(clone(), { history: { lookbackDays: 90, retentionDays: 0 } }).history.retentionDays, 0);
  validationErrors(() => mergeSettings(clone(), { workday: { days: [1, 7] } }));
  validationErrors(() => mergeSettings(clone(), { autopilot: { mode: "turbo" } }));
  validationErrors(() => mergeSettings(clone(), { alerts: { weeklyThresholds: [1, 2, 3, 4, 5, 6, 7] } }));
  validationErrors(() => mergeSettings(clone(), { workday: { startHour: 9.5 } }));
});

test("mergeSettings rejects non-object patches", () => {
  for (const patch of [null, 5, "x", [1]]) {
    const errors = validationErrors(() => mergeSettings(clone(), patch));
    assert.deepEqual(errors, ["settings update must be an object"]);
  }
});

test("mergeSettings turns wrong-typed groups into validation errors, not crashes", () => {
  // A PATCH body is user input: wrong types must surface as SettingsValidationError (HTTP 400), never a TypeError (500).
  const patches: unknown[] = [
    { workday: null },
    { delivery: null },
    { history: null },
    { workday: { days: 1 } },
    { alerts: { thresholds: 50 } },
    { delivery: { webhookUrl: 123 } },
  ];
  for (const patch of patches) {
    validationErrors(() => mergeSettings(clone(), patch));
  }
});

test("validateWebhookUrl accepts public https URLs", () => {
  assert.equal(validateWebhookUrl("https://discord.com/api/webhooks/1/abc"), null);
  assert.equal(validateWebhookUrl("https://hooks.slack.com/services/T/B/x"), null);
  assert.equal(validateWebhookUrl("https://8.8.8.8/hook"), null);
  assert.equal(validateWebhookUrl("https://172.32.0.1/hook"), null); // just outside 172.16/12
});

test("validateWebhookUrl rejects non-https and malformed URLs", () => {
  assert.match(validateWebhookUrl("http://example.com/hook")!, /https/);
  assert.match(validateWebhookUrl("ftp://example.com/hook")!, /https/);
  assert.match(validateWebhookUrl("not a url")!, /valid URL/);
  assert.match(validateWebhookUrl("https://example.com/" + "a".repeat(500))!, /too long/);
});

test("validateWebhookUrl rejects localhost, private, link-local and CGNAT IPv4", () => {
  for (const url of [
    "https://localhost/hook",
    "https://LOCALHOST:8443/hook",
    "https://api.localhost/hook",
    "https://printer.local/hook",
    "https://metadata.internal/hook",
    "https://127.0.0.1/hook",
    "https://127.1/hook", // URL parser normalizes to 127.0.0.1
    "https://0x7f000001/hook",
    "https://0.0.0.0/hook",
    "https://10.1.2.3/hook",
    "https://172.16.0.1/hook",
    "https://172.31.255.255/hook",
    "https://192.168.1.1/hook",
    "https://169.254.169.254/latest/meta-data",
    "https://100.64.0.1/hook",
  ]) {
    assert.match(validateWebhookUrl(url) ?? "accepted", /public host/, url);
  }
});

test("validateWebhookUrl rejects IPv6 literals", () => {
  for (const url of ["https://[::1]/hook", "https://[fe80::1]/hook", "https://[::ffff:127.0.0.1]/hook", "https://[2606:4700::1]/hook"]) {
    assert.match(validateWebhookUrl(url) ?? "accepted", /public host/, url);
  }
});

test("validateWebhookUrl rejects fully-qualified localhost with a trailing dot", () => {
  // "localhost." resolves to loopback exactly like "localhost" (SSRF bypass).
  assert.match(validateWebhookUrl("https://localhost./hook") ?? "accepted", /public host/);
  assert.match(validateWebhookUrl("https://api.localhost./hook") ?? "accepted", /public host/);
});

test("isValidTimezone", () => {
  assert.equal(isValidTimezone("UTC"), true);
  assert.equal(isValidTimezone("America/New_York"), true);
  assert.equal(isValidTimezone("Asia/Kolkata"), true);
  assert.equal(isValidTimezone("Mars/Olympus"), false);
  assert.equal(isValidTimezone(""), false);
  assert.equal(isValidTimezone(42), false);
  assert.equal(isValidTimezone(null), false);
  assert.equal(isValidTimezone("A".repeat(65)), false);
});

test("SSRF guard: single-label hosts, reserved ranges and v4-mapped v6 are private", async () => {
  const { isPrivateAddress } = await import("../src/settings.js");
  for (const u of ["https://redis/hook", "https://192.0.0.5/x", "https://198.18.0.1/x", "https://224.0.0.1/x"]) {
    assert.notEqual(validateWebhookUrl(u), null, u);
  }
  for (const a of ["::ffff:127.0.0.1", "10.1.2.3", "fd00::1", "fe80::1", "::1", "169.254.169.254"]) {
    assert.equal(isPrivateAddress(a), true, a);
  }
  for (const a of ["8.8.8.8", "2606:4700::6810:84e5", "162.159.135.232"]) assert.equal(isPrivateAddress(a), false, a);
  assert.equal(validateWebhookUrl("https://discord.com/api/webhooks/1/x"), null);
});

test("settings drop inherited/prototype key names instead of storing them", () => {
  const next = mergeSettings(structuredClone(DEFAULT_SETTINGS), JSON.parse('{"constructor":{"x":1},"__proto__":{"polluted":true},"toString":"x"}'));
  assert.equal(Object.hasOwn(next, "constructor"), false);
  assert.equal(Object.hasOwn(next, "toString"), false);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});
