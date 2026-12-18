# Activity Logging Base

**Your whole day, recorded — without willpower.**

Phone, PC, browser, and eventually voice: everything you do flows
into one timeline and lands on Google Calendar as blocks, so the day
is simply there afterwards. Nobody has to remember it, reconstruct
it, or write it down. And it runs on free tiers — **¥0, no metered
billing, always on.**

[日本語](README.ja.md) · [Design document](DESIGN.md) ·
[Privacy policy](PRIVACY.md)

![Cost: ¥0](https://img.shields.io/badge/cost-%C2%A50%20(free%20tiers)-brightgreen)
![Always on](https://img.shields.io/badge/always-on-blue)

## The idea

People mostly live on their phone and their PC. People talk. People
exist on a timeline. If those streams are captured automatically and
merged well, "what did I actually do today?" stops being a memory
test and becomes something you just look at.

That is the base this project builds:

- **Every source, one record shape.** Phone sessions, PC foreground
  windows, browser tabs, Claude Code hooks, harvested logs — all
  enter as timestamped activity records through one ingest endpoint.
  Audio transcripts, environmental sound, and morning plans plug
  into the same shape, so the base grows by adding sources, never by
  redesigning the pipeline.
- **One timeline, on your calendar.** Records are blocked and written
  to dedicated Google Calendars. One app per block, never
  over-fragmented: short detours fold into the neighbouring block's
  description, longer ones stand as their own block. Detours stay
  visible instead of being averaged away.
- **Honest time.** A block's span and the actual foreground time
  inside it are kept separate, so "7 hours on the phone" style
  misreadings never happen.
- **Coverage you can watch shrink.** "Record everything" is measured
  daily — recorded time over waking time, gaps classified as sleep /
  AFK / unknown. The unknown gap shrinking is the definition of
  done, and it is a number, not a feeling.
- **It notices when it stops.** Every device sends heartbeats. A
  device that goes silent is reported the next morning, instead of
  the gap surfacing weeks later.
- **Deterministic core.** Ingest, blocking, and calendar writing are
  plain code that runs whether or not any AI is awake. An LLM can
  add daily summaries and classification help on top, in a position
  where its failure cannot lose a single record.
- **¥0 by construction.** Cloudflare Workers + D1 free tiers and the
  Google Calendar API. Exceeding a free limit errors instead of
  billing, so the cost cannot silently grow. Flat or free, never
  metered.

## Architecture

```mermaid
flowchart LR
  A[Android<br/>ScreenTime Bridge] --> I
  B[Win/Mac<br/>agents] --> I
  C[Browser extension<br/>tab title/URL] --> I
  D[Claude Code hooks] --> I
  E[Log harvest<br/>JSONL/Unity/history] --> I
  I[Cloudflare Worker<br/>POST /ingest<br/>per-device write token] --> DB[(D1<br/>raw records)]
  DB --> CRON[Cron, nightly, split runs<br/>blocking, deterministic]
  CRON --> CAL[Google Calendar<br/>dedicated calendars<br/>idempotent writes]
```

Raw records stay in D1, so blocking is recomputed server-side: improve
the algorithm and past days are rewritten idempotently. The record
shape already carries the connection point for audio — transcript,
speaker, confidence, and a reference to the audio itself — so voice
joins the same timeline when it arrives.

## Components

| Component | What it does |
|---|---|
| [`worker/`](worker/README.md) | Ingest, D1 storage, heartbeat monitoring, blocking, coverage, Calendar writer, nightly cron. Deployed and smoke-tested; 38 tests |
| [`agent-windows/`](agent-windows/README.md) | Go single exe: foreground app + window title + idle, local queue, batch upload, autostart; 21 tests |
| [`agent-mac/`](agent-mac/README.md) | Swift agent: frontmost app, Accessibility window title, idle, launchd |
| ScreenTime Bridge (Android) | Phone usage sessions dual-written into ingest, plus heartbeat |
| [`browser-extension/`](browser-extension/README.md) | Chrome/Edge MV3 extension: tab title/domain, audible flag, exclusion list; 26 tests |
| [`claude-hooks/`](claude-hooks/README.md) | Claude Code hooks (prompt points, passive running intervals) + JSONL harvest; 15 tests |
| Audio | 24h recording → transcript and environmental-sound records in the same schema — the step that completes the picture |

## Quick start

Your own Cloudflare account (free tier is enough) and a Google
account for Calendar output.

```sh
# 1. Server: create D1, apply schema, set secrets, deploy.
#    Exact steps, including the OAuth consent-screen ordering, are
#    in worker/README.md.
cd worker
npx wrangler d1 create activity-logging
npx wrangler d1 execute activity-logging --remote --file=migrations/schema.sql
npx wrangler secret put DEVICE_TOKENS   # JSON: {"win-home":"<token>", ...}
npx wrangler secret put READ_TOKEN
npx wrangler deploy

# 2. One agent per PC (see each component README for config):
#    Windows: agent-windows/README.md
#    macOS:   agent-mac/README.md
```

Then `GET /health/devices` with the read token shows each device and
its latest heartbeat. Calendar writing activates once the Google
secrets are configured; publish the OAuth consent screen to
production before consenting, so the refresh token does not expire
after 7 days ([`worker/README.md`](worker/README.md) walks through
it).

## Privacy, by design

Recording everything only works if the data is yours:

- Data rests only in **your** Cloudflare account and **your** Google
  Calendar. There is no third-party server in the middle.
- The agents capture app, window/tab title, and idle state — never
  keystrokes, screenshots, page body text, or form input.
  Incognito/Private windows stay private.
- URLs are reduced to their domain by default.
- An exclusion list drops matching records at ingest; excluded
  intervals keep only their time span, so coverage stays honest.
- Calendar descriptions carry app name, active time, and detour
  notes — title text stays in your database.
- Per-device write-only tokens: a leaked device token can inject
  fake data for that device, but cannot read history. Revocation is
  replacing one secret.

## Cost

| Item | Cost |
|---|---|
| Cloudflare Workers + D1 + Cron | ¥0 (free tier; overage errors, does not bill) |
| Google Calendar API | ¥0 |
| Agents / extension (self-built) | ¥0 |
| Optional LLM subscription for summaries | Existing plan; the base runs without it |

Expected load is a few hundred requests and ~10k records per day —
well inside the free tiers (design document §6).

## Where it stands, and what is next

The base is built and the server is live: ingest, heartbeat
monitoring, blocking with span/active separation, coverage, and the
Calendar writer are deployed and unit-tested, and agents for
Windows, Mac, and Android are ready to install.

Next steps, in order:

1. Install the agents on real devices and watch the first full days
   land on the calendar.
2. Unity/OS log backfill.
3. Classification-rule upkeep, retention pruning, past-data
   migration.
4. Audio joins the same schema — voice, conversation, and
   environmental sound on the same timeline as everything else.

## Documentation

- [DESIGN.md](DESIGN.md) — the full design: purpose, schema,
  platform matrix, blocking algorithm, privacy, cost, build order.
- Component READMEs: [worker](worker/README.md) ·
  [agent-windows](agent-windows/README.md) ·
  [agent-mac](agent-mac/README.md)

## Contributing

Issues and pull requests are welcome. Code follows Google's comment
style and naming conventions for each language (JavaScript, Go,
Swift, Kotlin). Please run the component tests before submitting
(`node --test` in `worker/`, `go test ./...` in `agent-windows/`,
`swift test` in `agent-mac/`).

## License

License to be decided by the owner (TBD). Until a license file is
added, all rights are reserved.
