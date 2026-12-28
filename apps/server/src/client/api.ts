/** Typed client for the Limitly JSON API. Mirrors the shapes in packages/core. */

export interface WindowStat {
  startedAt?: string;
  used: number;
  limit: number | null;
  pct: number | null;
  resetsAt: string;
  minutesToReset: number;
  perModel: Array<{ model: string; count: number }>;
}
export interface Snapshot {
  fiveHour: WindowStat | null;
  weekly: { used: number; limit: number | null; pct: number | null; resetsAt?: string | null };
  resetGrants: { eligible: boolean } | null;
  useItOrLoseIt: boolean;
  burnRateEta: string | null;
  fetchedAt: string;
}
export interface NotificationRow {
  id: number;
  kind: string;
  message: string;
  created_at: string;
  read_at: string | null;
}
export interface Slot {
  key: string;
  scheduledFor: string;
  index: number;
}
export interface AutopilotRun {
  id: number;
  slot_key: string;
  status: "fired" | "skipped" | "failed" | "manual";
  detail: string | null;
  created_at: string;
}
export type AutopilotMode = "off" | "fixed" | "autopilot";

export interface Me {
  connected: boolean;
  accountId?: string;
  /** "local": usage comes from the user's own machine; the server holds no Claude token. */
  source?: "oauth" | "local";
  display_name?: string | null;
  window_schedule_hour: number | null;
  snapshot: Snapshot | null;
  health?: { lastError: { kind: string; message: string; at: string } | null; lastSuccessAt: string | null };
  timezone?: string;
  autopilot?: { mode: AutopilotMode; next: Slot | null; lastRun: AutopilotRun | null };
  unread?: number;
  notifications: NotificationRow[];
}

export interface Settings {
  timezone: string;
  workday: { startHour: number; endHour: number; days: number[] };
  autopilot: { mode: AutopilotMode; fixedHour: number; leadMinutes: number | null; keepChain: boolean };
  alerts: {
    thresholds: number[];
    weeklyThresholds: number[];
    resetNotice: boolean;
    useItOrLoseIt: boolean;
    useItLeadMinutes: number;
    minHeadroomPct: number;
    paceWarning: boolean;
    weeklyPaceWarning: boolean;
    quietHours: { enabled: boolean; startHour: number; endHour: number };
  };
  delivery: { webhookUrl: string | null };
  history: { lookbackDays: 7 | 14 | 30 | 90; retentionDays: number };
}

export interface WorkdaySuggestion {
  startHour: number;
  endHour: number;
  days: number[];
  basedOnDays: number;
}

export interface AutopilotInfo {
  mode: AutopilotMode;
  timezone: string;
  workday: Settings["workday"];
  plan: {
    leadMinutes: number;
    windows: Array<{ start: number; end: number; workMinutes: number; startLabel: string; endLabel: string }>;
    windowsInWorkday: number;
    baselineWindows: number;
    capacityGain: number;
  };
  upcoming: Slot[];
  runs: AutopilotRun[];
  suggestion: WorkdaySuggestion | null;
}

export interface HistoryReport {
  days: number;
  timezone: string;
  summary: {
    windows: number;
    completedWindows: number;
    activeDays: number;
    windowsPerActiveDay: number | null;
    avgUtilization: number | null;
    unusedShare: number | null;
    lockouts: number;
    autopilotGain: number;
  };
  daily: Array<{ date: string; windows: number; avgPeakPct: number | null; lockouts: number }>;
  heatmap: number[][];
  weeklyTrend: Array<{ at: string; pct: number }>;
  modelMix: Array<{ model: string; count: number; share: number }>;
  windows: Array<{
    startedAt: string;
    resetsAt: string;
    date: string;
    peakUsed: number;
    limit: number | null;
    peakPct: number | null;
    completed: boolean;
    lockedOut: boolean;
    perModel: Array<{ model: string; count: number }>;
  }>;
  suggestion: WorkdaySuggestion | null;
}

export interface AccountInfo {
  id: string;
  display_name: string | null;
  created_at: string;
  api_key: string;
  statusline_url: string;
  source?: "oauth" | "local";
  /** Local-agent accounts only. */
  ingest_key?: string;
  agent_url?: string;
  setup_command?: string;
}

export interface LocalSetup {
  ingest_key: string;
  agent_url: string;
  setup_command: string;
}

export class ApiError extends Error {
  status: number;
  errors: string[];
  constructor(status: number, message: string, errors: string[] = []) {
    super(message);
    this.status = status;
    this.errors = errors;
  }
}

async function request<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { error: text };
  }
  if (res.status === 401 && data?.code === "auth_required" && location.pathname !== "/login") {
    // The login expired or was revoked: back to the sign-in page.
    location.assign("/login");
  }
  if (!res.ok) throw new ApiError(res.status, data?.error ?? `HTTP ${res.status}`, data?.errors ?? []);
  return data as T;
}

export interface AuthUser {
  id: string;
  email: string;
}

/**
 * Who this browser is: a signed-in user, a guest (no login, but a Claude
 * account connected through the one-click path), or neither.
 */
export interface AuthSession {
  user: AuthUser | null;
  guest: boolean;
}

async function authSession(): Promise<AuthSession> {
  try {
    const res = await fetch("/api/auth/me", { cache: "no-store" });
    const data = (await res.json().catch(() => null)) as { user?: AuthUser; guest?: boolean } | null;
    if (res.ok && data?.user) return { user: data.user, guest: false };
    return { user: null, guest: data?.guest === true };
  } catch {
    return { user: null, guest: false };
  }
}

/** The signed-in Limitly user, or null when logged out or a guest. */
async function authMe(): Promise<AuthUser | null> {
  return (await authSession()).user;
}

export interface PingSettings {
  fiveHourReset: boolean;
  usage80: boolean;
  weeklyReset: boolean;
}

interface Weather {
  total: number;
  tighter: number;
  vote: boolean | null;
}

export interface DashboardData {
  accountId: string;
  forecast: {
    resetsAt: number;
    utilizationPct: number;
    projectedCapAt: number | null;
    percentagePointsPerHour: number | null;
    confidence: "low" | "medium" | "high";
  } | null;
  pings: PingSettings;
  weather: Weather;
}

export interface DrainEvent {
  id: number;
  kind: "fast_burn" | "expired_unused";
  scope: "5h" | "weekly";
  detectedAt: string;
  fromPct: number;
  toPct: number;
  minutes: number | null;
  note: string;
}

export const api = {
  authMe,
  authSession,
  signup: (email: string, password: string) =>
    request<{ ok: boolean; user: AuthUser }>("POST", "/api/auth/signup", { email, password }),
  login: (email: string, password: string) =>
    request<{ ok: boolean; user: AuthUser }>("POST", "/api/auth/login", { email, password }),
  logout: () => request<{ ok: boolean }>("POST", "/api/auth/logout"),
  drain: () => request<{ accountId: string; events: DrainEvent[] }>("GET", "/api/drain"),
  dashboard: () => request<DashboardData>("GET", "/api/dashboard"),
  savePings: (settings: PingSettings) => request<PingSettings>("PUT", "/api/dashboard/pings", settings),
  voteWeather: (tighter: boolean) => request<Weather>("PUT", "/api/dashboard/weather", { tighter }),
  me: () => request<Me>("GET", "/api/me"),
  settings: () => request<{ settings: Settings }>("GET", "/api/settings"),
  saveSettings: (patch: unknown) => request<{ settings: Settings }>("PUT", "/api/settings", { settings: patch }),
  testWebhook: (url: string) => request<{ ok: boolean; error?: string }>("POST", "/api/settings/test-webhook", { url }),
  autopilot: () => request<AutopilotInfo>("GET", "/api/autopilot"),
  previewPlan: (workday: Settings["workday"], leadMinutes: number | null) =>
    request<AutopilotInfo["plan"]>("POST", "/api/autopilot/plan", { workday, leadMinutes }),
  startNow: () => request<{ ok: boolean }>("POST", "/api/autopilot/start-now"),
  history: (days: number) => request<HistoryReport>("GET", `/api/history?days=${days}`),
  notifications: () => request<{ notifications: NotificationRow[]; unread: number }>("GET", "/api/notifications"),
  markRead: () => request<{ ok: boolean }>("POST", "/api/notifications/read"),
  account: () => request<AccountInfo>("GET", "/api/account"),
  rotateKey: () => request<{ api_key: string }>("POST", "/api/account/rotate-key"),
  createLocalAccount: () => request<LocalSetup & { ok: boolean }>("POST", "/api/local/accounts"),
  rotateIngestKey: () => request<LocalSetup & { ok: boolean }>("POST", "/api/account/rotate-ingest-key"),
  deleteAccount: () => request<{ ok: boolean; switched_to: string | null }>("DELETE", "/api/account"),
  accounts: () =>
    request<{ accounts: Array<{ id: string; display_name: string | null; connected_at: string; current: boolean }> }>(
      "GET",
      "/api/accounts"
    ),
  switchAccount: (id: string) => request<{ ok: boolean }>("POST", "/api/switch", { account_id: id }),
  poll: () => request<{ ok: boolean }>("POST", "/api/poll"),
};

/** Browser timezone, for "use my timezone" in settings. */
export function browserTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}
