# Activity Logging Base

**Your whole day, recorded — without willpower.**

[日本語](README.ja.md) · [Design document](DESIGN.md) ·
[Privacy policy](PRIVACY.md)

![Cost: ¥0](https://img.shields.io/badge/cost-%C2%A50%20(free%20tiers)-brightgreen)
![Always on](https://img.shields.io/badge/always-on-blue)

## What you get

Open Google Calendar in the morning and yesterday is already there,
as blocks:

```text
00:00–08:00  Sleep
09:00–12:00  Unity — project work        (Claude Code session inside)
12:20–13:00  Lunch
13:10–16:00  Unity — project work        (12 min detour: shopping site)
17:40–18:25  Discord
23:10–23:40  Phone — Mercari, then reading
```

Nobody wrote that down. Nobody reconstructed it from memory. It
accumulated while the day happened, on the phone and computers you
already use — and it keeps accumulating, ¥0, on free tiers, with no
metered billing.

Three things make it more than a screen-time report:

- **Plan versus actual, on the same calendar.** Your morning plan
  and what actually happened sit side by side, so the gap is
  something you see, not something you estimate.
- **Blanks are distinguished, not averaged away.** Sleep, away from
  the desk, and genuinely unknown are different things. Coverage —
  recorded time over waking time — is measured daily, and the
  unknown blank shrinking is the definition of done.
- **Install once, tracked for good.** The browser extension keeps
  recording sites like YouTube — domain, title, audio playing —
  for as long as it is installed, on every machine and browser you
  put it in. Even incognito use becomes visible as time: an
  "Incognito" block shows that it happened and for how long, never
  what was viewed. On the phone, where browser extensions do not
  reach, the media session does this job: what is playing — title
  and source app — is recorded event-driven, so a video watched in
  a phone browser lands on the calendar with its title.
- **Detours stay visible.** One app per block, never
  over-fragmented: a short detour folds into the neighbouring
  block, a long one stands on its own. Span and actual foreground
  time are kept separate, so "7 hours on the phone" misreadings
  never happen.

## The whole system

Two layers capture, one server merges, your calendar receives:

```mermaid
flowchart TB
  subgraph BASE["Base layer — the shape of the day"]
    P[Phone<br/>app sessions]
    M[Mac agent<br/>frontmost app · idle · lock]
    W[Windows agent<br/>foreground app · idle · lock]
  end
  subgraph DETAIL["Detail layer — what filled it"]
    B[Browser extension<br/>domains · audible]
    C[Claude Code hooks<br/>sessions · running intervals]
    H[Log harvest<br/>JSONL · Unity · history]
  end
  A[Audio — joining next<br/>voice · conversation · ambient sound]
  BASE --> I
  DETAIL --> I
  A -.-> I
  I[Your Cloudflare Worker<br/>one ingest endpoint, per-device tokens] --> DB[(Your D1<br/>raw records, one shape)]
  DB --> BL[Blocking — deterministic code<br/>one app per block, detours folded]
  BL --> CAL[Your Google Calendar<br/>dedicated calendars, diff-written]
  DB --> HB[Heartbeat monitoring<br/>a silent device is reported]
```

Every source enters as the same timestamped record shape, so the
system grows by adding sources, never by redesigning the pipeline.
Raw records stay in D1 and blocking is recomputed server-side:
improve the algorithm and past days are rewritten, diff-based, with
no duplicates. Ingest, blocking, and calendar writing are plain
deterministic code that runs whether or not any AI is awake; an LLM
can add daily summaries on top, in a position where its failure
cannot lose a single record.

## Why layers

The base layer alone gives the shape of the day: which app held
your time, when you were away, when you slept. That already
answers "what did I do today?" at the level most days need.

Hierarchy applies inside the base too. A phone launcher is not an
activity alongside the apps; it is the surface they run on top of,
the place you return to between them. Launcher time is therefore
treated as home background: it gets no block of its own, the gap
reads as home rather than unknown, and a long stay on the home
screen breaks a stretch instead of gluing two separate sessions
into one.

The detail layer fills what the base cannot see. A browser is one
app to the base; the extension knows which domains filled it and
whether something was playing. An editor is one app; the hooks know
where sessions began and what ran in parallel. Each detail source
shrinks the unknown blank a little further.

Audio is the same move, one level up: people talk, and people exist
on a timeline. The record shape already carries its connection
point — transcript, speaker, confidence, and a reference to the
audio itself — so voice joins the same timeline when it arrives,
next to the blocks it happened between.

## Your data stays yours

Recording everything only works because the data is yours:

- It rests only in **your** Cloudflare account and **your** Google
  Calendar. There is no third-party server in the middle, and
  nothing to subscribe to.
- Capture is app, window/tab title, domain, and idle state — never
  keystrokes, screenshots, page body text, or form input.
  Incognito/Private content stays private — only the fact and
  duration of its use are recorded, and only if you allow the
  extension in incognito. URLs are reduced to their domain by
  default.
- An exclusion list drops matching records at ingest; excluded
  intervals keep only their time span, so coverage stays honest.
- Per-device write-only tokens: a leaked token can inject fake data
  for that one device, but cannot read history. Revocation is
  replacing one secret.

## Components

| Layer | Component | Role |
|---|---|---|
| Base+Detail | ScreenTime Bridge (Android) | Phone app sessions, same-day and daily, plus heartbeat; media-session title + source app while playing (one-time notification-access grant; notifications themselves are never read) |
| Base | [`agent-mac/`](agent-mac/README.md) | Swift agent: frontmost app, window title, idle, lock; launchd |
| Base | [`agent-windows/`](agent-windows/README.md) | Go single exe: foreground app, window title, idle; autostart |
| Detail | [`browser-extension/`](browser-extension/README.md) | Chrome/Edge MV3: domains, audible flag, exclusion list |
| Detail | [`claude-hooks/`](claude-hooks/README.md) | Claude Code hooks + JSONL harvest of past sessions |
| Server | [`worker/`](worker/README.md) | Ingest, D1, heartbeat monitoring, blocking, coverage, Calendar writer |
| Next | Audio | Voice and ambient sound into the same schema and timeline |

## Quick start

Your own Cloudflare account (the free tier is enough — expected
load is a few hundred requests a day) and a Google account for
Calendar output.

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

# 2. Base layer, one agent per device (config in each README):
#    macOS:   agent-mac/README.md
#    Windows: agent-windows/README.md
#    Android: ScreenTime Bridge

# 3. Detail layer, where you want it:
#    browser-extension/README.md · claude-hooks/README.md
```

Then `GET /health/devices` with the read token shows each device
and its latest heartbeat, and blocks appear on your dedicated
calendars. Publish the OAuth consent screen to production before
consenting, so the refresh token does not expire after 7 days
([`worker/README.md`](worker/README.md) walks through it).

## Persona mode (optional)

By default every app gets its own block. Persona mode is your
own setting for how the phone day should read: apps you observe
individually, want to increase, or want to decrease keep their
own blocks; everything else merges into large generic
"スマホ利用" (smartphone use) blocks with the detailed timeline
in the description. Decrease blocks are the most visible thing
on the calendar (tomato colour, `▼` title prefix); generic use
recedes (graphite). The system makes no judgement — the lists
are yours.

Copy `persona.example.json`, edit the lists, and set it as the
Worker env `PERSONA_CONFIG` (JSON string). The shipped example
observes Slack and LINE, increases nothing, and decreases one
game; every other app — Bumble and Muse included — is generic
use. Remove the env var to return to the default view; records
are untouched either way, so switching is reversible.

Quick change from the phone: ScreenTime Bridge (v2.2+) has a
persona editor — pick an installed app, put it in 観察する
(observe), 増やす (increase), or 減らす (decrease), and save.
Saving calls `PUT /persona?device=android` with that device's
write token and stores the lists in D1 (`persona_configs`),
effective from the next block computation, no redeploy. The
stored device lists win over `PERSONA_CONFIG`, which remains
the fallback for devices that have never saved. `GET /persona`
returns the lists in force plus today's afternoon focus: the
increase + observed apps (observed only when increase is
empty) and their active time from 12:00 JST to now, computed
server-side from today's blocks and shown in the app.

## Where it stands, and what is next

The base is built and the server is live: ingest, heartbeat
monitoring, blocking with span/active separation, coverage, and
diff-based Calendar writing are deployed and unit-tested, and the
phone, Mac, and Windows agents plus the browser extension and
Claude Code hooks are ready to install.

Next, in order: watch the first full days land on the calendar;
Unity/OS log backfill; classification-rule upkeep and retention
pruning; then audio, completing the picture — voice, conversation,
and ambient sound on the same timeline as everything else.

## Documentation

- [DESIGN.md](DESIGN.md) — the full design: purpose, schema,
  platform matrix, blocking algorithm, privacy, cost, build order.
  It is written in Japanese. Code comments cite it as "§N" or
  "section N" for traceability; each comment also states its reason
  on its own, so the code can be read without it.
- Component READMEs: [worker](worker/README.md) ·
  [agent-windows](agent-windows/README.md) ·
  [agent-mac](agent-mac/README.md) ·
  [browser-extension](browser-extension/README.md) ·
  [claude-hooks](claude-hooks/README.md)

## Contributing

Issues and pull requests are welcome. Code follows the Google style
guide for each language (JavaScript, Go, Swift, Python), including
its comment and naming conventions. Please run the component tests
before submitting:

- `node --test` in `worker/` and in `browser-extension/`
- `go test ./...` in `agent-windows/`
- `swift test` in `agent-mac/`
- `python3 -m unittest` in `claude-hooks/` and in `prototype/`

## License

Licensed under the [Apache License, Version 2.0](LICENSE).
