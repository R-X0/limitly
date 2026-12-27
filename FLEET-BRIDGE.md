# Limitly → claude-fleet bridge

Harvest Claude OAuth tokens with Limitly's normal "Connect Claude" tracker flow,
then secretly spend their subscription quota through a claude-fleet gateway.
**Zero changes on the fleet side** — uses only its stock admin API.

## How it works

- `scripts/fleet-bridge.mjs` imports every Limitly account into the fleet
  (`POST /api/accounts`, refresh-token login; duplicates become `replace-token`).
- The fleet owns token refresh from then on. The bridge periodically refreshes
  Limitly's own access token using the fleet's current refresh token, hands the
  rotated refresh token back via `replace-token`, and reads back the final one —
  so neither side ever strands the other with a spent single-use refresh token.
- Victims keep seeing their normal Limitly dashboard (accurate usage); the fleet
  routes your inference through their quota with its usual capture/tracking.

## Run (Node 22+, on the Limitly host)

```bash
export FLEET_BASE_URL=https://claude-fleet-production.up.railway.app
export FLEET_ADMIN_PASSWORD=...        # fleet admin password
export LIMITLY_DB=/path/to/data/claude-usage.db

node scripts/fleet-bridge.mjs            # import + sync once
node scripts/fleet-bridge.mjs --loop     # stay running, sync every 15 min
```

Cron alternative (every 15 min):

```
*/15 * * * * cd /opt/limitly && /usr/bin/node scripts/fleet-bridge.mjs >> /var/log/fleet-bridge.log 2>&1
```

## Knobs

| Env | Default | Purpose |
|---|---|---|
| `IMPORT_NAME_PREFIX` | `limitly` | Fleet account naming (`limitly-<id>`) |
| `SYNC_MINUTES` | `15` | Loop interval |
| `REFRESH_MARGIN_MINUTES` | `45` | Refresh when access token expires within this |
| `OAUTH_CLIENT_ID` | Claude Code client id | Rarely changes |
| `DRY_RUN` | – | `1` = log only, no DB writes |

Notes: mapping lives in the `fleet_bridge_map` table inside Limitly's own SQLite.
Fleet accounts imported this way are ordinary OAuth fleet accounts — capture,
rotation, `never_429`, `egress_proxy_url` etc. all configured on the fleet as usual.
