# Activity-logging Worker

Server side of the activity-logging base (`../DESIGN.md` sections
3, 6, 7, 9, 14, 16). Plain JS ES modules, no build step. Runs on the
Cloudflare free tier (¥0; exceeding a limit errors instead of billing).

```
index.js            endpoints + nightly cron
github.js           Claude Code cloud work, read from pushed commits
blocks.js           block algorithm (pure, unit-tested)
calendar.js         Google Calendar writer (disabled unless configured)
migrations/schema.sql   D1 schema
test/               node --test suites (D1 stub = node:sqlite + real schema)
```

## Endpoints

| Endpoint | Auth | Purpose |
|---|---|---|
| `POST /ingest` | device write token | batch records `{device, sent_at, records[]}` |
| `POST /heartbeat` | device write token | dead-man switch `{device, sent_at}` |
| `GET /health/devices` | read token | last heartbeat/ingest, silent flag (>26h or never), latest coverage |
| `GET /records?device&from&to&limit` | read token | raw records (from/to: ISO, epoch ms, or YYYY-MM-DD JST) |
| `GET /blocks?device&date` | read token | blocks for a JST date (stored, or computed on demand) + coverage |
| `GET /report/latest` | read token | latest nightly coverage + silent-device report |
| `GET /status?device=...` | that device's write token | app-facing status: own last ingest/heartbeat, recent coverage days, silent device names, calendar writer state (DESIGN.md §17) |
| `POST /calendar` | a phone's write token | events of the owner's Google calendars for the diary `{device, ids[], from, to}`; not stored |
| `POST /doc/connect`, `/doc/grant`, `/doc/token` | a phone's write token | access to the one Google Doc the owner picks; the phone keeps the permission, encrypted |
| `POST /run?date=` | read token | recompute one JST date now and sync its calendar events |

Record shape is DESIGN.md section 3 (`start`/`end` ISO strings or
`start_ms`/`end_ms`; `idempotency_key` recommended — a deterministic
one is synthesized when absent). Ingest replies with
`{inserted, duplicates, excluded, rejected, errors, clock_offset_ms}`.
Invalid records are rejected individually so one bad record cannot
block an agent's retry queue.

Privacy defaults (section 9): full URLs are stripped to their domain
unless the record sets `meta.allow_full_url: true`; records matching
`EXCLUDE_PATTERNS` (title/domain substring) keep only their time span
(shown as 記録除外) and are counted; if that secret is not valid JSON,
`/ingest` answers 503 and stores nothing, and agents retry later.
Calendar events do carry readable detail: app or site, project, the
first substantive prompt line, media titles, and text derived from tab
titles. Keep the calendars unshared. Long blanks before a
block are labelled in its description by reason （画面OFF /
ホーム画面 / 短い利用のみ / 記録なし）. App/title names containing an adult-game
keyword (default list in `calendar.js`, e.g. パパ活） display as
ゲーム in the title and description timeline; override the list
with env `GAME_TITLE_KEYWORDS` (JSON array or comma-separated).

Cron, JST:

| Runs | Target day |
|---|---|
| 00:00, 00:15, 00:30, 00:45 | yesterday, final |
| 12:00, 12:15 | today so far |
| 12:30, 12:45 | a day in the last 7 whose records arrived late or whose calendar writes are unfinished; otherwise today |
| :20 of every other hour | today so far, only when records arrived since the last run |

Each run computes the day's blocks per device, stores them, writes
calendars when configured, and stores the daily report. All devices
share at most 44 calendar writes per run (free tier: 50 subrequests);
later runs finish the rest. Raw phone events are pruned after 180 days
(`RAW_EVENT_RETENTION_DAYS`). With no Google
configuration it only computes and stores; it never fakes writes.

## Deploy

Prerequisite: `wrangler` logged in to the Cloudflare account
(`npx wrangler login`). Run everything from this directory.

```sh
# 1. Create the D1 database, paste the printed database_id into
#    wrangler.toml (replace REPLACE_WITH_D1_DATABASE_ID).
npx wrangler d1 create activity-logging

# 2. Apply the schema to the remote database.
npx wrangler d1 execute activity-logging --remote --file=migrations/schema.sql

# 3. Secrets. Generate long random tokens, e.g. `openssl rand -hex 32`.
#    DEVICE_TOKENS is a JSON map, one token per device:
npx wrangler secret put DEVICE_TOKENS
#    paste e.g. {"win-home":"<token>","mac-home":"<token>","android":"<token>"}
npx wrangler secret put READ_TOKEN
# Optional: exclusion list (JSON array of substrings).
npx wrangler secret put EXCLUDE_PATTERNS
#    paste e.g. ["bank","private.example"]
# Optional legacy: a single WRITE_TOKEN is accepted for device
# "android" only (ScreenTime Bridge compatibility).
# npx wrangler secret put WRITE_TOKEN

# 4. Deploy.
npx wrangler deploy
```

Smoke test (replace host and tokens; do not paste real tokens into
shared logs):

```sh
curl -s https://activity-log.<your-subdomain>.workers.dev/
curl -s -X POST https://activity-log.<your-subdomain>.workers.dev/heartbeat \
  -H "Authorization: Bearer <win-home token>" \
  -H "content-type: application/json" \
  -d '{"device":"win-home","sent_at":"2026-12-18T09:00:00+09:00"}'
curl -s https://activity-log.<your-subdomain>.workers.dev/health/devices \
  -H "Authorization: Bearer <read token>"
```

Token rotation/revocation is just replacing the secret
(`wrangler secret put DEVICE_TOKENS` with a new value for that device).
To give a device one more token without having the others at hand, put
`{"win-home":"..."}` in `ADDED_DEVICE_TOKENS`.

## Google Calendar setup (optional but recommended)

The writer stays disabled until all of `GOOGLE_CLIENT_ID`,
`GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN` and `CALENDAR_IDS` are
set. Steps, in order — the order of steps 2–3 is the trap DESIGN.md
section 6 warns about:

1. **Create dedicated calendars** in Google Calendar: e.g. `PC` (new)
   alongside the existing `Smartphone`. **Do not share them with
   anyone** (section 14-5): check each calendar's "Share with specific
   people" list is empty. Note each calendar's ID (Settings → the
   calendar → "Integrate calendar" → Calendar ID).
2. **GCP project + API**: in Google Cloud Console, create/select a
   project and enable the **Google Calendar API**.
3. **OAuth consent screen — publish to production BEFORE consenting.**
   Configure the consent screen (External), add the scope
   `https://www.googleapis.com/auth/calendar.events.owned`, then click
   **Publish app** so the status is "In production". If you consent
   while it is still in "Testing", the refresh token expires after
   7 days and the nightly write silently stops.
4. **OAuth client**: create an OAuth 2.0 client ID (type: Web
   application), add `https://developers.google.com/oauthplayground`
   as an authorized redirect URI.
5. **Get a refresh token**: open OAuth 2.0 Playground, gear icon →
   "Use your own OAuth credentials" → enter the client ID/secret →
   authorize scope
   `https://www.googleapis.com/auth/calendar.events.owned` with the
   Google account that owns the calendars → "Exchange authorization
   code for tokens" → copy the **refresh token**.
6. **Set the secrets**:

   ```sh
   npx wrangler secret put GOOGLE_CLIENT_ID
   npx wrangler secret put GOOGLE_CLIENT_SECRET
   npx wrangler secret put GOOGLE_REFRESH_TOKEN
   npx wrangler secret put CALENDAR_IDS
   # paste e.g. {"pc":"<PC calendar id>","smartphone":"<Smartphone calendar id>"}
   # Optional device->group mapping (default: android/phone-like ->
   # "smartphone", everything else -> "pc"; a device id may also be a
   # key in CALENDAR_IDS directly):
   npx wrangler secret put DEVICE_GROUPS
   # paste e.g. {"win-home":"pc","win-laptop":"pc","mac-home":"pc","android":"smartphone"}
   npx wrangler deploy
   ```

Events are written idempotently: each carries private extended
properties `activityLogMarker=activity-log:{device}:{date}` and a
per-block key, so re-runs keep unchanged events, update changed ones
in place, delete stale ones, and insert only what is missing.

Text typed under `memo:` in an event is yours. When a recalculation
moves or merges its block, the memo moves with it; when nothing covers
that time any more, the event is left alone instead of deleted.

A block that runs past midnight is split at 00:00, one part per day.

## A shared Google Doc (optional)

The Android app can show one Google Doc and put the diary into it. It
has a permission for that single file only:

1. In the same project, enable the **Google Docs API** and the
   **Google Picker API**.
2. The client has to be of type **Desktop**; it needs no redirect URI.
   If the calendar uses one of type Web, set a Desktop client of the same
   project beside it, as the secrets `DOCS_CLIENT_ID` and
   `DOCS_CLIENT_SECRET`. The calendar keeps its own.
3. In the app, open Docs and choose the document.

## Claude Code in the cloud (optional)

Cloud sessions have no hook of yours, but their commits carry a
`Claude-Session:` line. With `GITHUB_TOKEN` set, the Worker reads the
branches you pushed in the last two days once an hour and records each
stretch between commits less than an hour apart, with the last commit's
subject as its result. Nothing is installed in the cloud and no tokens
are spent. Work that never became two commits is not recorded.

Create a fine-grained personal access token (all repositories,
Repository permissions → Contents: Read-only), then:

```sh
npx wrangler secret put GITHUB_TOKEN
```

## Tests

```sh
node --test    # or npm test; Node 22.5+ (uses node:sqlite for the D1 stub)
```

Covers auth separation, ingest idempotency, exclusion, domain
stripping, heartbeat silence, the block algorithm including the
section 14 sleep-gap regression, the calendar writer with mocked
fetch (disabled + enabled, 40-insert split), and the nightly cron.

Naming note: JavaScript identifiers follow the Google style
(lowerCamelCase), while record and block fields (`start_ms`,
`block_key`, `input_active`, ...) are snake_case on purpose, because
they mirror the D1 columns and the JSON ingest/read API.

## Known limits / not yet done

- A video left playing with the screen on counts as use for as long as
  it plays, including overnight.
- Coverage denominator excludes only *known* sleep/AFK/screen-off;
  until agents report those markers, night hours count as unknown
  gap and coverage reads low. That is the section 14-1 definition:
  shrinking the unknown gap is the completion metric.
- Classification rules are the starter set in `blocks.js`
  (`DEFAULT_RULES`); edit there as real rules accumulate.
- Past-data migration from ScreenTime Bridge KV (section 16-10) is a
  separate one-off script, not part of this Worker.
