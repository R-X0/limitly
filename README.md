# claude-usage-app

A free **Claude usage tracker** — web app + CLI. Users connect their own Claude account
(same OAuth flow as `claude /login`) and see:

- **5-hour window**: % used + exact reset countdown
- **Weekly limit**: % used
- **Per-model breakdown** for the current window
- **"Your quota just reset"** notification (detected between polls)
- **Amber "use it or lose it" state** when the window resets soon with usage remaining
- **Burn-rate ETA** — "at this pace: empty ~6PM"
- **Window scheduler** — "start my window at 9AM": fires one minimal API call
  (claude-haiku, `max_tokens: 1`) at the chosen time to start the 5-hour clock
- **Statusline mode** — `claude-usage statusline` (or a plain `curl` of `/api/statusline?key=...`) prints one line for Claude Code users
- **Terms / Privacy pages** that honestly state: *we store your access token to fetch
  your usage data* (disclosed retention)

## v2: autopilot, settings, history, alerts

- **Autopilot** (`/autopilot`): plans your 5-hour windows around your workday and opens each with one 1-token request; never fires while a window is running.
- **History** (`/history`): lookback analytics, heatmap, weekly trend, CSV export (`/api/history.csv`).
- **Alerts** (`/alerts`): thresholds, use-it-or-lose-it, pace warnings; optional Discord/Slack/JSON webhook.
- **Settings** (`/settings`): timezone, alerts, quiet hours, retention, CLI key, account deletion.

The CLI key (`?key=` / `x-api-key`) is read-only: it works for `GET /api/statusline` and `GET /api/me` only.
Set `SESSION_SECRET` in production so sessions survive deploys.
`DISABLE_SCHEDULERS=1` serves the app without polling or autopilot (demos, tests).

## Monorepo layout (npm workspaces, Node 20+, TypeScript)

| Package | What it is |
| --- | --- |
| `packages/core` | OAuth PKCE flow, usage API client + parser, PostgreSQL store (token rotation is transactional), window-start ping. Tests included. |
| `apps/server` | Express web app: OAuth connect/callback, dashboard (React, bundled with esbuild to `public/app.js`), JSON API, statusline endpoint, usage polling cron, window scheduler. |
| `apps/cli` | `claude-usage` CLI: `statusline`, `login`, `me`. |

## Setup

```bash
npm install --include=dev
npm run build     # tsc for all packages + client bundle
npm test          # OAuth + usage tests (mocked Anthropic endpoints)
```

### Run the web app

```bash
cd apps/server
npm start          # listens on PORT (default 3000)
```

Open `http://localhost:3000`, click **Connect Claude** — a new tab opens the Anthropic
OAuth consent page on claude.com. After you approve, that page **displays an
authorization code**; paste it into the input on the Connect page. You're then
signed in, and the confirmation page shows your **API key** — save it for
CLI/statusline use.

### Use the CLI

The CLI is not published to npm. Do not run `npx limitly` or `npx claude-usage`:
both names belong to unrelated packages. Run it from this repo instead:

```bash
npm install && npm run build
alias claude-usage="node $PWD/apps/cli/dist/src/cli.js"

# Option A: via your deployed web app
export CLAUDE_USAGE_SERVER=https://your-app.example.com
export CLAUDE_USAGE_KEY=<key shown after connecting>
claude-usage statusline         # → "5h 42% · resets 18:00 · wk 42%"

# Option B: standalone (local OAuth login, tokens cached in ~/.claude-usage.json)
claude-usage login
claude-usage statusline
claude-usage me                 # full snapshot as JSON
```

No install at all: `curl -s "https://your-app.example.com/api/statusline?key=<key>"`.

For Claude Code, add to `~/.claude/settings.json`:

```json
{ "statusLine": { "type": "command", "command": "node /path/to/claude-usage-app/apps/cli/dist/src/cli.js statusline" } }
```

## Environment variables (server)

| Var | Default | Notes |
| --- | --- | --- |
| `PORT` | `3000` | HTTP port |
| `BASE_URL` | `http://localhost:PORT` | Public origin for links |
| `OAUTH_REDIRECT_URI` | Claude's official `https://platform.claude.com/oauth/code/callback` | Override (rarely needed — Claude only supports its official redirect for the code flow) |
| `DATABASE_URL` | `postgres://localhost:5432/claude_usage` | PostgreSQL connection string (schema is created on startup) |
| `SESSION_SECRET` | random per boot | HMAC key for session cookies; set it in prod |
| `TOKEN_ENCRYPTION_KEY` | dev: auto-created `<DATABASE_PATH>.key` | 32-byte key (base64 or hex) that encrypts OAuth tokens at rest. **Required when `NODE_ENV=production`.** Generate: `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`. Losing it means every user must reconnect. |
| `POLL_MINUTES` | `10` | Usage poll interval per account (min 1) |

## Database

PostgreSQL via `pg` (connection pool). Tables: `accounts` (tokens, api_key,
window schedule), `usage_snapshots` (one row per poll, JSON), `notifications`.
Refresh tokens are **single-use** and rotate on every refresh — the swap runs in
a single UPDATE, so a crash can never lose the new token. The schema is created
or migrated automatically on startup.

Access and refresh tokens are **encrypted at rest** with AES-256-GCM (`packages/core/src/tokenCrypto.ts`, format `enc:v1:<iv>:<tag>:<ct>`). Existing plaintext rows are encrypted in place the first time the store opens.

## Deploy (Railway or any Node host)

1. Point the service at `apps/server` (or a Dockerfile that runs `npm ci && npm run build && npm start` from the repo root, `start` dir `apps/server`).
2. Set `BASE_URL` to the public URL, `SESSION_SECRET` to a random string, `NODE_ENV=production`, `TOKEN_ENCRYPTION_KEY` (see above), and optionally `POLL_MINUTES`.
3. Point `DATABASE_URL` at a PostgreSQL database (Railway's PostgreSQL plugin, or any host); data lives there, not on a local volume.
4. No build-time secrets needed — OAuth client id is the public Claude CLI one.

## OAuth / API notes

- Authorize: `https://claude.com/cai/oauth/authorize` with PKCE (S256), client
  id `9d1c250a-e61b-44d9-88ed-5944d1962f5e`, scopes
  `org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers`.
- Token exchange: `POST https://platform.claude.com/v1/oauth/token` (JSON body).
- Usage: `GET https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1`
  with `Authorization: Bearer …`, `anthropic-beta: oauth-2025-04-20`, and
  `User-Agent: claude-cli/2.1.322 (external, cli)` — **without the CLI user-agent
  the cedar_ember reset-grants block reports `eligible: false`** (kept in
  `packages/core/src/usage.ts`).

## Testing

`npm test` runs the core test suite with **fully mocked Anthropic endpoints**
(fetch is injected): PKCE shape, authorize URL params, token exchange/refresh
rotation (and rejection of incomplete responses), usage fetch headers, parsing
(percent, reset countdown, weekly, per-model, reset grants, use-it-or-lose-it,
burn-rate ETA), statusline formatting, and quota-reset detection.

See `roadmap.md` for v2 plans.
