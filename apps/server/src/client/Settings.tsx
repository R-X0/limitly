import React, { useEffect, useMemo, useState } from "react";
import { api, browserTimezone } from "./api.js";
import type { AccountInfo, Settings } from "./api.js";
import { IconAlert, IconBell, IconCheck, IconClock, IconCode, IconCopy, IconEyeOff, IconTerminal } from "./icons.js";
import { HourSelect, Segmented, Toggle, toast } from "./ui.js";

const THRESHOLD_CHOICES = [25, 50, 60, 70, 75, 80, 90, 95];
const LEAD_CHOICES = [10, 15, 20, 30, 45, 60, 90, 120];
const HEADROOM_CHOICES = [5, 10, 15, 20, 25, 30, 40, 50];
const RETENTION = [
  { value: 30, label: "30 days" },
  { value: 90, label: "90 days" },
  { value: 180, label: "180 days" },
  { value: 365, label: "1 year" },
  { value: 0, label: "Forever" },
];

const SECTIONS = [
  { id: "general", label: "General" },
  { id: "alerts", label: "Alerts" },
  { id: "delivery", label: "Delivery" },
  { id: "data", label: "History & data" },
  { id: "cli", label: "CLI & statusline" },
  { id: "danger", label: "Account" },
];

function allTimezones(current: string): string[] {
  const intl = Intl as unknown as { supportedValuesOf?: (k: string) => string[] };
  const list = intl.supportedValuesOf ? intl.supportedValuesOf("timeZone") : [];
  return [...new Set(["UTC", current, browserTimezone(), ...list])];
}

function ThresholdPicker({ value, onChange, label }: { value: number[]; onChange: (v: number[]) => void; label: string }) {
  return (
    <div className="chips-pick" role="group" aria-label={label}>
      {THRESHOLD_CHOICES.map((t) => {
        const on = value.includes(t);
        return (
          <button
            key={t}
            type="button"
            aria-pressed={on}
            className={on ? "on" : ""}
            onClick={() => onChange(on ? value.filter((x) => x !== t) : [...value, t].sort((a, b) => a - b))}
          >
            {t}%
          </button>
        );
      })}
    </div>
  );
}

export function SettingsPage({ onChange }: { onChange: () => void }) {
  const [saved, setSaved] = useState<Settings | null>(null);
  const [draft, setDraft] = useState<Settings | null>(null);
  const [account, setAccount] = useState<AccountInfo | null>(null);
  const [saving, setSaving] = useState(false);
  const [errors, setErrors] = useState<string[]>([]);

  useEffect(() => {
    api
      .settings()
      .then((r) => {
        setSaved(r.settings);
        setDraft(r.settings);
      })
      .catch((e) => toast(`Couldn't load settings: ${(e as Error).message}`, "error"));
    api.account().then(setAccount).catch(() => undefined);
  }, []);

  const dirty = useMemo(() => JSON.stringify(draft) !== JSON.stringify(saved), [draft, saved]);
  const tzs = useMemo(() => allTimezones(saved?.timezone ?? "UTC"), [saved?.timezone]);

  if (!draft || !saved) return <div className="page-loading">Loading settings…</div>;
  const set = (fn: (d: Settings) => Settings) => setDraft((d) => (d ? fn(structuredClone(d)) : d));
  const al = draft.alerts;

  const save = async () => {
    setSaving(true);
    setErrors([]);
    try {
      // Autopilot and workday have their own page; settings saves everything else.
      const { autopilot: _a, workday: _w, ...rest } = draft;
      const r = await api.saveSettings(rest);
      setSaved(r.settings);
      setDraft(r.settings);
      toast("Settings saved");
      onChange();
    } catch (e) {
      const err = e as { errors?: string[]; message: string };
      setErrors(err.errors?.length ? err.errors : [err.message]);
      toast("Some settings need fixing", "error");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="page settings">
      <div className="page-head">
        <div>
          <h1>Settings</h1>
          <p className="page-sub">Alerts, delivery, data retention and your CLI key. Autopilot lives on its own page.</p>
        </div>
      </div>

      <div className="settings-layout">
        <nav className="settings-nav" aria-label="Settings sections">
          {SECTIONS.map((s) => (
            <a key={s.id} href={`#${s.id}`}>
              {s.label}
            </a>
          ))}
        </nav>

        <div className="settings-body">
          {errors.length > 0 && (
            <div className="banner banner-error">
              <IconAlert size={18} />
              <div>
                {errors.map((e) => (
                  <div key={e}>{e}</div>
                ))}
              </div>
            </div>
          )}

          <section className="card" id="general">
            <div className="card-head">
              <h2>
                <IconClock size={16} /> General
              </h2>
            </div>
            <div className="field">
              <span className="field-label">Timezone</span>
              <span className="field-hint">Used for the autopilot plan, quiet hours, alert times and history.</span>
              <div className="field-row">
                <select
                  aria-label="Timezone"
                  value={draft.timezone}
                  onChange={(e) => set((d) => ({ ...d, timezone: e.target.value }))}
                >
                  {tzs.map((z) => (
                    <option key={z} value={z}>
                      {z.replace(/_/g, " ")}
                    </option>
                  ))}
                </select>
                {draft.timezone !== browserTimezone() && (
                  <button className="btn btn-ghost" onClick={() => set((d) => ({ ...d, timezone: browserTimezone() }))}>
                    Use {browserTimezone().replace(/_/g, " ")}
                  </button>
                )}
              </div>
            </div>
          </section>

          <section className="card" id="alerts">
            <div className="card-head">
              <h2>
                <IconBell size={16} /> Alerts
              </h2>
            </div>
            <div className="field">
              <span className="field-label">5-hour window thresholds</span>
              <span className="field-hint">Alert once per window when usage crosses each of these.</span>
              <ThresholdPicker
                label="5-hour thresholds"
                value={al.thresholds}
                onChange={(v) => set((d) => ({ ...d, alerts: { ...d.alerts, thresholds: v } }))}
              />
            </div>
            <div className="field">
              <span className="field-label">Weekly limit thresholds</span>
              <ThresholdPicker
                label="Weekly thresholds"
                value={al.weeklyThresholds}
                onChange={(v) => set((d) => ({ ...d, alerts: { ...d.alerts, weeklyThresholds: v } }))}
              />
            </div>
            <div className="toggle-list">
              <Toggle
                label="Use it or lose it"
                hint="Warn before a window resets with capacity still unused."
                checked={al.useItOrLoseIt}
                onChange={(v) => set((d) => ({ ...d, alerts: { ...d.alerts, useItOrLoseIt: v } }))}
              />
              {al.useItOrLoseIt && (
                <div className="field-row sub-row">
                  <span className="muted small">Warn</span>
                  <select
                    aria-label="Minutes before reset"
                    value={al.useItLeadMinutes}
                    onChange={(e) => set((d) => ({ ...d, alerts: { ...d.alerts, useItLeadMinutes: Number(e.target.value) } }))}
                  >
                    {LEAD_CHOICES.map((m) => (
                      <option key={m} value={m}>
                        {m} min before reset
                      </option>
                    ))}
                  </select>
                  <span className="muted small">when at least</span>
                  <select
                    aria-label="Minimum unused capacity"
                    value={al.minHeadroomPct}
                    onChange={(e) => set((d) => ({ ...d, alerts: { ...d.alerts, minHeadroomPct: Number(e.target.value) } }))}
                  >
                    {HEADROOM_CHOICES.map((m) => (
                      <option key={m} value={m}>
                        {m}% unused
                      </option>
                    ))}
                  </select>
                </div>
              )}
              <Toggle
                label="Pace warning"
                hint="Warn when your burn rate will hit the 5-hour limit well before it resets."
                checked={al.paceWarning}
                onChange={(v) => set((d) => ({ ...d, alerts: { ...d.alerts, paceWarning: v } }))}
              />
              <Toggle
                label="Weekly pace warning"
                hint="Warn when you're on track to run out before the weekly reset."
                checked={al.weeklyPaceWarning}
                onChange={(v) => set((d) => ({ ...d, alerts: { ...d.alerts, weeklyPaceWarning: v } }))}
              />
              <Toggle
                label="Reset notice"
                hint="Tell me when a fresh 5-hour window opens."
                checked={al.resetNotice}
                onChange={(v) => set((d) => ({ ...d, alerts: { ...d.alerts, resetNotice: v } }))}
              />
              <Toggle
                label="Quiet hours"
                hint="Alerts still land in the app, but nothing is pushed to your webhook."
                checked={al.quietHours.enabled}
                onChange={(v) => set((d) => ({ ...d, alerts: { ...d.alerts, quietHours: { ...d.alerts.quietHours, enabled: v } } }))}
              />
              {al.quietHours.enabled && (
                <div className="field-row sub-row">
                  <span className="muted small">From</span>
                  <HourSelect
                    label="Quiet hours start"
                    value={al.quietHours.startHour}
                    onChange={(h) => set((d) => ({ ...d, alerts: { ...d.alerts, quietHours: { ...d.alerts.quietHours, startHour: h } } }))}
                  />
                  <span className="muted small">to</span>
                  <HourSelect
                    label="Quiet hours end"
                    value={al.quietHours.endHour}
                    onChange={(h) => set((d) => ({ ...d, alerts: { ...d.alerts, quietHours: { ...d.alerts.quietHours, endHour: h } } }))}
                  />
                </div>
              )}
            </div>
          </section>

          <WebhookSection draft={draft} set={set} />

          <section className="card" id="data">
            <div className="card-head">
              <h2>
                <IconEyeOff size={16} /> History &amp; data
              </h2>
            </div>
            <div className="field">
              <span className="field-label">Default lookback</span>
              <span className="field-hint">The range the History page opens with.</span>
              <Segmented
                label="Default lookback"
                value={draft.history.lookbackDays}
                options={[7, 14, 30, 90].map((d) => ({ value: d as 7 | 14 | 30 | 90, label: `${d} days` }))}
                onChange={(v) => set((d) => ({ ...d, history: { ...d.history, lookbackDays: v } }))}
              />
            </div>
            <div className="field">
              <span className="field-label">Keep usage data for</span>
              <span className="field-hint">Older snapshots are deleted automatically every hour.</span>
              <select
                aria-label="Retention"
                value={draft.history.retentionDays}
                onChange={(e) => set((d) => ({ ...d, history: { ...d.history, retentionDays: Number(e.target.value) } }))}
              >
                {RETENTION.map((r) => (
                  <option key={r.value} value={r.value}>
                    {r.label}
                  </option>
                ))}
              </select>
              {draft.history.retentionDays !== 0 && draft.history.retentionDays < draft.history.lookbackDays && (
                <p className="field-error">Keep data at least as long as your lookback ({draft.history.lookbackDays} days).</p>
              )}
            </div>
          </section>

          <CliSection account={account} setAccount={setAccount} />
          <DangerSection />
        </div>
      </div>

      {dirty && (
        <div className="save-bar">
          <span>You have unsaved changes.</span>
          <div className="save-bar-actions">
            <button className="btn btn-ghost" onClick={() => { setDraft(saved); setErrors([]); }} disabled={saving}>
              Discard
            </button>
            <button className="btn btn-primary" onClick={save} disabled={saving}>
              {saving ? "Saving…" : "Save changes"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function WebhookSection({ draft, set }: { draft: Settings; set: (fn: (d: Settings) => Settings) => void }) {
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; msg: string } | null>(null);
  const url = draft.delivery.webhookUrl ?? "";
  const kind = /discord(app)?\.com/.test(url) ? "Discord" : /hooks\.slack\.com/.test(url) ? "Slack" : url ? "JSON" : null;

  const test = async () => {
    setTesting(true);
    setResult(null);
    try {
      await api.testWebhook(url);
      setResult({ ok: true, msg: "Test alert delivered." });
    } catch (e) {
      const err = e as { message: string };
      setResult({ ok: false, msg: err.message });
    } finally {
      setTesting(false);
    }
  };

  return (
    <section className="card" id="delivery">
      <div className="card-head">
        <h2>
          <IconBell size={16} /> Delivery
        </h2>
        {kind && <span className="chip">{kind} webhook</span>}
      </div>
      <div className="field">
        <span className="field-label">Webhook URL</span>
        <span className="field-hint">
          Push alerts to Discord, Slack or any https endpoint. Leave empty to keep alerts in the app only.
        </span>
        <div className="field-row">
          <input
            type="url"
            className="text-input"
            placeholder="https://discord.com/api/webhooks/…"
            value={url}
            spellCheck={false}
            onChange={(e) => {
              setResult(null);
              const v = e.target.value.trim();
              set((d) => ({ ...d, delivery: { webhookUrl: v === "" ? null : v } }));
            }}
          />
          <button className="btn btn-ghost" onClick={test} disabled={!url || testing}>
            {testing ? "Sending…" : "Send test"}
          </button>
        </div>
        {result && <p className={result.ok ? "field-ok" : "field-error"}>{result.msg}</p>}
      </div>
    </section>
  );
}

function CliSection({ account, setAccount }: { account: AccountInfo | null; setAccount: (a: AccountInfo) => void }) {
  const [reveal, setReveal] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  if (!account) return null;
  const cmd = `curl -s "${account.statusline_url}"`;
  const copy = async (label: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(label);
      setTimeout(() => setCopied(null), 1500);
    } catch {
      toast("Couldn't copy to clipboard", "error");
    }
  };
  const rotate = async () => {
    if (!window.confirm("Rotate your CLI key? Anything using the old key stops working.")) return;
    const r = await api.rotateKey();
    setAccount({
      ...account,
      api_key: r.api_key,
      statusline_url: account.statusline_url.replace(account.api_key, r.api_key),
    });
    toast("New key generated");
  };
  const rotateIngest = async () => {
    if (!window.confirm("Rotate your local agent key? Rerun the setup command afterwards on each machine.")) return;
    const r = await api.rotateIngestKey();
    setAccount({ ...account, ingest_key: r.ingest_key, setup_command: r.setup_command });
    toast("New agent key generated");
  };
  const setup = account.setup_command ?? "";
  const maskedSetup = account.ingest_key ? setup.replace(account.ingest_key, `${account.ingest_key.slice(0, 8)}…`) : setup;
  return (
    <section className="card" id="cli">
      <div className="card-head">
        <h2>
          <IconTerminal size={16} /> CLI &amp; statusline
        </h2>
      </div>
      {account.source === "local" && setup && (
        <div className="field">
          <span className="field-label">Local agent setup</span>
          <span className="field-hint">
            Run once on each machine where you use Claude Code. It sends only your usage percentages; your Claude login
            never leaves the machine.
          </span>
          <div className="code-line">
            <IconCode size={15} />
            <code>{reveal ? setup : maskedSetup}</code>
            <button className="copy-btn" onClick={() => copy("setup", setup)}>
              {copied === "setup" ? <IconCheck size={15} /> : <IconCopy size={15} />}
              <span>{copied === "setup" ? "Copied" : "Copy"}</span>
            </button>
          </div>
          <div className="field-row">
            <button className="btn btn-ghost" onClick={rotateIngest}>
              Rotate agent key
            </button>
          </div>
        </div>
      )}
      <div className="field">
        <span className="field-label">Your CLI key</span>
        <div className="field-row">
          <code className="key">{reveal ? account.api_key : `${account.api_key.slice(0, 6)}${"•".repeat(22)}`}</code>
          <button className="btn btn-ghost" onClick={() => setReveal((v) => !v)}>
            {reveal ? "Hide" : "Show"}
          </button>
          <button className="btn btn-ghost" onClick={() => copy("key", account.api_key)}>
            {copied === "key" ? <IconCheck size={15} /> : <IconCopy size={15} />} Copy
          </button>
          <button className="btn btn-ghost" onClick={rotate}>
            Rotate
          </button>
        </div>
      </div>
      <div className="field">
        <span className="field-label">Statusline one-liner</span>
        <span className="field-hint">Prints e.g. "5h 62% · resets 14:32 · wk 41%". Drop it into your Claude Code statusLine command.</span>
        <div className="code-line">
          <IconCode size={15} />
          <code>{reveal ? cmd : cmd.replace(account.api_key, `${account.api_key.slice(0, 6)}…`)}</code>
          <button className="copy-btn" onClick={() => copy("cmd", cmd)}>
            {copied === "cmd" ? <IconCheck size={15} /> : <IconCopy size={15} />}
            <span>{copied === "cmd" ? "Copied" : "Copy"}</span>
          </button>
        </div>
      </div>
    </section>
  );
}

function DangerSection() {
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const del = async () => {
    setBusy(true);
    try {
      await api.deleteAccount();
      window.location.href = "/";
    } catch (e) {
      toast(`Couldn't delete: ${(e as Error).message}`, "error");
      setBusy(false);
    }
  };
  return (
    <section className="card card-danger" id="danger">
      <div className="card-head">
        <h2>
          <IconAlert size={16} /> Delete this account's data
        </h2>
      </div>
      <p className="muted small">
        Permanently deletes this Claude account's tokens, usage history, alerts, autopilot log and settings from Limitly.
        This can't be undone. Your Claude account itself is not affected.
      </p>
      <div className="field-row danger-row">
        <input
          className="text-input"
          placeholder='Type "delete" to confirm'
          value={confirm}
          onChange={(e) => setConfirm(e.target.value)}
          aria-label="Type delete to confirm"
        />
        <button className="btn btn-danger" disabled={confirm.trim().toLowerCase() !== "delete" || busy} onClick={del}>
          {busy ? "Deleting…" : "Delete everything"}
        </button>
      </div>
    </section>
  );
}
