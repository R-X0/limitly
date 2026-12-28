/**
 * Per-account settings: schema, defaults, validation and partial merge.
 *
 * Stored as one JSON document per account so new settings can ship without a
 * schema migration. Every read goes through `withDefaults`, every write
 * through `mergeSettings`, which validates the merged result.
 */

export type AutopilotMode = "off" | "fixed" | "autopilot";
export type LookbackDays = 7 | 14 | 30 | 90;

export interface Settings {
  /** IANA timezone used for schedules, quiet hours and history buckets. */
  timezone: string;
  workday: {
    /** Local hour the workday starts (0-23). */
    startHour: number;
    /** Local hour the workday ends (1-24, exclusive). */
    endHour: number;
    /** Weekdays the workday applies to, 0 = Sunday ... 6 = Saturday. */
    days: number[];
  };
  autopilot: {
    mode: AutopilotMode;
    /** "fixed" mode: start a window at this local hour every day. */
    fixedHour: number;
    /** Minutes before the workday to open the first window; null = optimize automatically. */
    leadMinutes: number | null;
    /** Re-open the next planned window at each planned reset during the workday. */
    keepChain: boolean;
  };
  alerts: {
    /** 5-hour window thresholds in percent, ascending. */
    thresholds: number[];
    /** Weekly limit thresholds in percent, ascending. */
    weeklyThresholds: number[];
    resetNotice: boolean;
    useItOrLoseIt: boolean;
    /** Minutes before a reset to warn about unused capacity. */
    useItLeadMinutes: number;
    /** Only warn when at least this percent of the window is unused. */
    minHeadroomPct: number;
    /** Warn when the burn rate will exhaust the window before it resets. */
    paceWarning: boolean;
    /** Warn when the weekly limit is on pace to run out before the weekly reset. */
    weeklyPaceWarning: boolean;
    quietHours: { enabled: boolean; startHour: number; endHour: number };
  };
  delivery: {
    /** https webhook (Discord, Slack or any JSON endpoint); null = in-app only. */
    webhookUrl: string | null;
  };
  history: {
    lookbackDays: LookbackDays;
    /** Delete snapshots older than this many days; 0 = keep forever. */
    retentionDays: number;
  };
}

export const DEFAULT_SETTINGS: Settings = {
  timezone: "UTC",
  workday: { startHour: 9, endHour: 18, days: [1, 2, 3, 4, 5] },
  autopilot: { mode: "off", fixedHour: 9, leadMinutes: null, keepChain: true },
  alerts: {
    thresholds: [50, 75, 90],
    weeklyThresholds: [75, 90],
    resetNotice: true,
    useItOrLoseIt: true,
    useItLeadMinutes: 30,
    minHeadroomPct: 10,
    paceWarning: true,
    weeklyPaceWarning: true,
    quietHours: { enabled: false, startHour: 22, endHour: 8 },
  },
  delivery: { webhookUrl: null },
  history: { lookbackDays: 30, retentionDays: 180 },
};

export const LOOKBACK_OPTIONS: LookbackDays[] = [7, 14, 30, 90];
export const RETENTION_OPTIONS = [0, 30, 90, 180, 365];

/** Deep partial for PATCH-style updates. */
export type SettingsPatch = {
  [K in keyof Settings]?: Settings[K] extends object
    ? Settings[K] extends unknown[]
      ? Settings[K]
      : { [P in keyof Settings[K]]?: Settings[K][P] extends object ? Partial<Settings[K][P]> : Settings[K][P] }
    : Settings[K];
};

export class SettingsValidationError extends Error {
  errors: string[];
  constructor(errors: string[]) {
    super(`invalid settings: ${errors.join("; ")}`);
    this.name = "SettingsValidationError";
    this.errors = errors;
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Recursively merge `patch` onto `base`; arrays and primitives replace. */
function deepMerge<T>(base: T, patch: unknown): T {
  if (!isPlainObject(patch) || !isPlainObject(base)) return (patch === undefined ? base : patch) as T;
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(patch)) {
    if (!Object.hasOwn(out, k)) continue; // unknown keys (incl. "constructor", "__proto__") are dropped
    out[k] = isPlainObject(v) && isPlainObject(out[k]) ? deepMerge(out[k], v) : v;
  }
  return out as T;
}

export function isValidTimezone(tz: unknown): tz is string {
  if (typeof tz !== "string" || tz.length === 0 || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const isInt = (v: unknown, min: number, max: number): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;

/** True for IP addresses a webhook must never reach: private, loopback, link-local, reserved, multicast. */
export function isPrivateAddress(addr: string): boolean {
  let a = addr.toLowerCase().replace(/^\[|\]$/g, "");
  const mapped = a.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) a = mapped[1];
  if (a.includes(":")) {
    return a === "::" || a === "::1" || /^f[cd]/.test(a) || /^fe[89ab]/.test(a) || a.startsWith("ff") || a.startsWith("::ffff:");
  }
  const m = a.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const [x, y, z] = [Number(m[1]), Number(m[2]), Number(m[3])];
  return (
    x === 0 || x === 10 || x === 127 || x >= 224 ||
    (x === 100 && y >= 64 && y <= 127) ||
    (x === 169 && y === 254) ||
    (x === 172 && y >= 16 && y <= 31) ||
    (x === 192 && y === 168) ||
    (x === 192 && y === 0 && z === 0) ||
    (x === 198 && (y === 18 || y === 19))
  );
}

/** Hostnames a user-supplied webhook may never target (SSRF guard). */
function isPrivateHost(host: string): boolean {
  // A trailing dot ("localhost.") is the same host to DNS; strip it before matching.
  const h = host.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) return true;
  if (h.includes(":")) return true; // IPv6 literals: never needed for a real webhook
  if (!h.includes(".")) return true; // single-label names resolve via internal search domains
  if (isPrivateAddress(h)) return true;
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

export function validateWebhookUrl(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return "webhook URL is not a valid URL";
  }
  if (u.protocol !== "https:") return "webhook URL must use https";
  if (isPrivateHost(u.hostname)) return "webhook URL must point to a public host";
  if (url.length > 500) return "webhook URL is too long";
  return null;
}

/** Validate a full settings document; returns a list of human-readable errors. */
export function validateSettings(s: Settings): string[] {
  const errors: string[] = [];
  if (!isValidTimezone(s.timezone)) errors.push("timezone must be a valid IANA timezone");

  const w = s.workday;
  if (!isInt(w.startHour, 0, 23)) errors.push("workday.startHour must be an integer 0-23");
  if (!isInt(w.endHour, 1, 24)) errors.push("workday.endHour must be an integer 1-24");
  if (isInt(w.startHour, 0, 23) && isInt(w.endHour, 1, 24) && w.endHour <= w.startHour)
    errors.push("workday.endHour must be after workday.startHour");
  if (!Array.isArray(w.days) || w.days.some((d) => !isInt(d, 0, 6)) || new Set(w.days).size !== w.days.length)
    errors.push("workday.days must be unique weekday numbers 0-6");

  const a = s.autopilot;
  if (!["off", "fixed", "autopilot"].includes(a.mode)) errors.push("autopilot.mode must be off, fixed or autopilot");
  if (!isInt(a.fixedHour, 0, 23)) errors.push("autopilot.fixedHour must be an integer 0-23");
  if (a.leadMinutes !== null && !isInt(a.leadMinutes, 0, 285)) errors.push("autopilot.leadMinutes must be null or 0-285");
  if (typeof a.keepChain !== "boolean") errors.push("autopilot.keepChain must be a boolean");
  if (a.mode === "autopilot" && Array.isArray(w.days) && w.days.length === 0)
    errors.push("autopilot needs at least one workday");

  const al = s.alerts;
  for (const key of ["thresholds", "weeklyThresholds"] as const) {
    const t = al[key];
    if (!Array.isArray(t) || t.length > 6 || t.some((x) => !isInt(x, 1, 100)))
      errors.push(`alerts.${key} must be up to 6 integers 1-100`);
  }
  for (const key of ["resetNotice", "useItOrLoseIt", "paceWarning", "weeklyPaceWarning"] as const) {
    if (typeof al[key] !== "boolean") errors.push(`alerts.${key} must be a boolean`);
  }
  if (!isInt(al.useItLeadMinutes, 5, 120)) errors.push("alerts.useItLeadMinutes must be 5-120");
  if (!isInt(al.minHeadroomPct, 1, 90)) errors.push("alerts.minHeadroomPct must be 1-90");
  const q = al.quietHours;
  if (!isPlainObject(q) || typeof q.enabled !== "boolean" || !isInt(q.startHour, 0, 23) || !isInt(q.endHour, 0, 23))
    errors.push("alerts.quietHours must have enabled, startHour 0-23 and endHour 0-23");

  const url = s.delivery.webhookUrl;
  if (url !== null) {
    if (typeof url !== "string") errors.push("delivery.webhookUrl must be a string or null");
    else {
      const err = validateWebhookUrl(url);
      if (err) errors.push(err);
    }
  }

  if (!LOOKBACK_OPTIONS.includes(s.history.lookbackDays)) errors.push("history.lookbackDays must be 7, 14, 30 or 90");
  if (!RETENTION_OPTIONS.includes(s.history.retentionDays))
    errors.push("history.retentionDays must be 0, 30, 90, 180 or 365");
  if (s.history.retentionDays !== 0 && s.history.retentionDays < s.history.lookbackDays)
    errors.push("history.retentionDays must be at least the lookback window");
  return errors;
}

/**
 * Structural check of a patch against the settings shape: wherever the
 * schema has an object, the patch must not put a non-object (null, number,
 * array...). Runs before merging so nothing downstream sees a wrong type.
 */
function shapeErrors(base: unknown, patch: unknown, path: string): string[] {
  if (!isPlainObject(base) || !isPlainObject(patch)) return [];
  const errors: string[] = [];
  for (const [k, v] of Object.entries(patch)) {
    if (!(k in base) || v === undefined) continue;
    const b = (base as Record<string, unknown>)[k];
    const p = path ? `${path}.${k}` : k;
    if (isPlainObject(b)) {
      if (!isPlainObject(v)) errors.push(`${p} must be an object`);
      else errors.push(...shapeErrors(b, v, p));
    } else if (Array.isArray(b) && !Array.isArray(v)) {
      errors.push(`${p} must be a list`);
    }
  }
  return errors;
}

/** Sort/dedupe lists and trim the webhook URL; tolerant of wrong types (validation reports those). */
function normalize(s: Settings): Settings {
  const sortUniq = (xs: unknown) =>
    Array.isArray(xs) ? [...new Set(xs)].sort((a, b) => Number(a) - Number(b)) : (xs as number[]);
  const url = s.delivery.webhookUrl as unknown;
  return {
    ...s,
    workday: { ...s.workday, days: sortUniq(s.workday.days) },
    alerts: {
      ...s.alerts,
      thresholds: sortUniq(s.alerts.thresholds),
      weeklyThresholds: sortUniq(s.alerts.weeklyThresholds),
    },
    delivery: {
      webhookUrl: typeof url === "string" ? (url.trim() === "" ? null : url.trim()) : (url as string | null),
    },
  };
}

/** validateSettings that reports instead of throwing on a malformed document. */
function safeValidate(s: Settings): string[] {
  try {
    return validateSettings(s);
  } catch (err) {
    return [`settings are malformed: ${String(err instanceof Error ? err.message : err)}`];
  }
}

/** Stored (possibly older, partial, or corrupt) JSON -> complete settings. Never throws. */
export function withDefaults(stored: unknown): Settings {
  const defaults = structuredClone(DEFAULT_SETTINGS);
  if (!isPlainObject(stored)) return defaults;
  // Drop any top-level group whose shape is wrong; keep the rest.
  const cleaned: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(stored)) {
    if (shapeErrors(DEFAULT_SETTINGS, { [k]: v }, "").length === 0) cleaned[k] = v;
  }
  const merged = normalize(deepMerge(defaults, cleaned));
  // A stored document that no longer validates (e.g. after a schema change)
  // falls back field-group by field-group rather than failing the request.
  if (safeValidate(merged).length === 0) return merged;
  const safe: Settings = structuredClone(DEFAULT_SETTINGS);
  for (const key of Object.keys(DEFAULT_SETTINGS) as (keyof Settings)[]) {
    const candidate = { ...safe, [key]: merged[key] } as Settings;
    if (safeValidate(candidate).length === 0) (safe as unknown as Record<string, unknown>)[key] = merged[key];
  }
  return safe;
}

/** Apply a partial update; throws SettingsValidationError with every problem found. */
export function mergeSettings(current: Settings, patch: unknown): Settings {
  if (!isPlainObject(patch)) throw new SettingsValidationError(["settings update must be an object"]);
  const shape = shapeErrors(current, patch, "");
  if (shape.length) throw new SettingsValidationError(shape);
  const next = normalize(deepMerge(current, patch));
  const errors = safeValidate(next);
  if (errors.length) throw new SettingsValidationError(errors);
  return next;
}
