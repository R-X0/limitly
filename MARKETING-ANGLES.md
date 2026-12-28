# Limitly — new advertising angles (with the features that make them true)

Every angle below is backed by something that actually exists in the product
(this branch). Where the ad simplifies, the "Truth" note says what's real.

## 1. "Claude refused. Limitly asked again." — the rescue engine

**Angle:** everyone knows the wall: mid-task, Claude answers *"You've reached
your usage limit."* We log the refusal, retry it, and downshift models until
it goes through. **In our first N requests, X of Y refusals were rescued.**

**Example ad narrative (r/ClaudeCode):**
> Asked Claude to finish a refactor at 4:58pm. "You've reached your usage
> limit." Normally you wait 3 hours or switch models by hand like a peasant.
> Limitly caught the 429, retried, dropped Opus → Sonnet, and the answer came
> back 2 seconds later. It logs every refusal, so you can see exactly how
> often it saves you. 4 out of 5 refused requests went through last week.

**Truth:** `POST /v1/rescue` (packages/core/src/rescue.ts) tries the requested
model, retries on 429/529/overloaded, and downshifts opus → sonnet → haiku.
Every attempt is logged to `rescue_events`; `/api/analytics` reports
requests / refusals / rescued / success rate — so quote YOUR real numbers,
e.g. "4 of my last 5 refused requests were rescued" once the data says so.
Non-retryable errors (400/401) pass through untouched.

**Example usage (what a user pastes once):**
```bash
curl -X POST "$CLAUDE_USAGE_SERVER/v1/rescue?key=$CLAUDE_USAGE_KEY" \
  -H 'content-type: application/json' \
  -d '{"model":"claude-opus-5-5","max_tokens":100,"messages":[{"role":"user","content":"finish this refactor"}]}'
# response headers: x-limitly-attempts: 2, x-limitly-rescued: 1, x-limitly-model: claude-sonnet-4-6
```

## 2. "Your 5-hour window starts when YOU do."

**Angle:** the 5-hour clock starts at your first prompt, which is why your
limit dies at 3pm. Set "start my window at 9AM" and the day lines up with
your work instead of your first sleepy "hi" at 7:42.

**Truth:** the window scheduler fires one 1-token haiku ping at the chosen
hour. It's literally one API call.

## 3. "Free Claude you already paid for." — use-it-or-lose-it

**Angle:** you pay for Max, your window resets with 40% unused, that quota
just evaporates. The amber warning tells you BEFORE it happens. Recover up
to ~30% more usable Claude without paying more.

**Truth:** `useItOrLoseIt` fires when the window resets within 30 minutes
with ≥5% remaining. The "~30%" is marketing; the warning is real.

## 4. "At this pace you're capped by 6:04pm."

**Angle:** burn-rate ETA = pace yourself like a battery icon. Know when to
downshift Opus → Sonnet BEFORE you're stuck.

**Truth:** `burnRateEta` projects from the current window's usage/elapsed,
clamped to the window reset.

## 5. "See your whole team's Claude seats at a glance."

**Angle (B2B):** which seats are idle? Who's about to hit the weekly cap?
Who's burning Opus on haiku tasks? One dashboard, every seat, grouped by
company, with per-model task categories and management advice.

**Truth:** `/team` + `/api/team`, advice engine in `advice.ts`, per-model
categorization, read-only share links for standup.

## 6. "Your usage, in your statusline, forever."

**Angle (retention more than acquisition):** you never have to open another
tab. `npx claude-usage statusline` prints `5h 62% · resets 14:32 · wk 41%`.

**Truth:** CLI + `/api/statusline`; every statusline poll is logged as a
retention event in analytics so we can prove the habit.

## Analytics that backs all of it

`GET /api/analytics?days=30` (admin key) returns: total visits, unique +
returning sessions, per-source funnel (visits → connect clicks → OAuth
completes per utm/referrer), daily traffic, and the rescue stats
(requests/refusals/rescued/succeeded). Quote real numbers in every ad.
