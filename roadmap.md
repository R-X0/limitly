# Roadmap — v2 and beyond

## v1.x (current)
- [x] OAuth PKCE connect flow
- [x] 5h + weekly usage dashboard with reset countdowns
- [x] Per-model breakdown
- [x] Quota-reset notification, use-it-or-lose-it amber state, burn-rate ETA
- [x] Window scheduler (start my 5h window at H:00)
- [x] CLI statusline mode

## v2 (shipped 2026-12-02)
- [x] **Settings** (per account, JSON document): timezone, workday, alert thresholds, quiet hours, webhook, lookback, retention
- [x] **Autopilot**: plans 5-hour windows around the workday (e.g. 9-18 -> 06:00 / 11:00 / 16:00, 3 windows instead of 2), skips when a window is running, retries failures, DST-safe, activity log
- [x] **Smart alerts**: 5h + weekly thresholds, use-it-or-lose-it, pace + weekly pace warnings, reset notice; deduped; Discord / Slack / JSON webhook delivery
- [x] **Lookback analytics**: 7/14/30/90-day history, unused capacity, lockouts, weekday x hour heatmap, weekly trend, model mix, learned workday suggestion, CSV export
- [x] **Multi-account** switcher (scoped to the browser's signed account list), CLI key rotation, self-serve data deletion

## v2.x — next
- Upsert accounts by Claude org/account id on reconnect (today a reconnect creates a second row)
- Email delivery for alerts

## v2 — original plan
- **Streaks**: days-in-a-row you used your full 5h window before reset; "you left
  40% on the table 3 days running" nudges. Needs snapshot retention (already stored).
- **Lookback analytics**: 7/30-day heat-map of window utilization, best hours to
  start a window, weekly limit trajectory ("you'll hit the weekly cap Friday").
- **Multi-account**: one login managing a personal + work Claude account (or a
  team lead viewing several seats); account switcher + per-account API keys.
- **Email/webhook notifications**: quota reset + use-it-or-lose-it alerts pushed,
  not just shown in the dashboard.
- **Forecast**: "at this pace you'll be limited by Thursday — start windows later."
- **Share card**: read-only public link with a pretty weekly summary.

## v3 — maybe
- Slack/Discord bot (`/claude-usage` slash command).
- Cost estimation for API-key users (skip_spend=0 path).
- Self-hosted single-binary mode (embed the server + CLI in one binary).
