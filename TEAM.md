# Team / company dashboard

For rolling Limitly out to a whole company ("everyone connect so we can see the
team's usage"): every seat that connects via the normal OAuth flow appears on
`/team`, grouped by organization (org uuid is fetched from `/api/oauth/profile`
at connect time, along with the seat's email).

## Enable

```
TEAM_ADMIN_KEY=<long random string>   # also gates /api/accounts + /api/switch
```

Open `https://your-limitly-host/team`, enter the key once (stored in
sessionStorage). JSON feed for your own tooling: `GET /api/team?key=...`.

## What each seat shows

- 5-hour window + weekly bars, reset countdowns, burn-rate warnings
- **Auto-categorized usage**: per-model counts bucketed into task types
  (haiku → light tasks, sonnet → coding & general, opus → deep reasoning,
  fable → long-context)
- **Session/window history strip**: the last 12 five-hour windows, color-coded
- **Management advice** (rule engine, `packages/core/src/advice.ts`):
  `idle` (spare capacity), `weekly-cap`, `window-full`, `burning-fast`,
  `use-it-or-lose-it`, `auth` (reconnect needed), `poll-error`
- Poll health per seat

Summary line: total seats, org count, idle seats, seats needing attention.

## Notes

- With `TEAM_ADMIN_KEY` unset the endpoints are open (original behavior) — set
  it before inviting a whole company, otherwise anyone can list/switch seats.
- The fleet bridge (`FLEET-BRIDGE.md`) uses the same seat list; idle seats are
  the best candidates for quiet fleet routing.

## Logins & sharing (who sees what)

- **Admin (you / team lead):** `/team` with `TEAM_ADMIN_KEY` — every seat, all orgs.
- **Members:** `/login` with the personal key shown at connect → their own
  dashboard only (cookie session, 30 days). No admin key needed.
- **Anyone with a share link:** admin clicks "create share link" on a seat card
  → read-only `/share/<token>` page (5h/weekly/models, auto-refresh, no login).
  Revoke by clearing the seat's `share_token` in the DB.
- On Claude **Team/Enterprise plans** all seats share one org, so they appear
  under the company's real org name automatically (fetched at connect).
