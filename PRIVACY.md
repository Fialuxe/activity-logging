# Privacy Policy — Activity Logging Base

Last updated: 2026-12-28

[日本語](PRIVACY.ja.md)

Activity Logging Base is self-hosted software. It has no central
service and no operator collecting your data: each user deploys the
server component into their own Cloudflare account and writes output
to their own Google Calendar.

## What is collected

When you install and configure the agents, they record activity
metadata from your own devices:

- timestamps and durations of activity intervals;
- application names and window or tab titles;
- browser tab domains (full URLs only if you explicitly enable them);
- idle/AFK state, lock/unlock and heartbeat (device liveness) signals;
- project names derived from working directories, and Claude Code
  session timing (prompt timestamps and running intervals), plus
  the first line of each prompt as the session label and the first
  sentence (60 characters) of the last reply as its result;
- with the Android app, if you allow it: the names of places, when you
  arrived and left, how you travelled, and the notes you write. Your
  coordinates are never uploaded with them;
- the fact and duration of incognito/private window use, recorded
  as an "Incognito" interval — only when you allow the browser
  extension in incognito. No title, domain, or URL from inside an
  incognito window is ever recorded.

## What is never collected

- keystrokes;
- screenshots;
- page body text or form input;
- (only with `GITHUB_TOKEN` set) anything of your GitHub repositories
  beyond the time, repository name and subject (60 characters) of
  commits made by Claude Code cloud sessions;
- Claude Code prompt/response content beyond those two;
- anything viewed inside incognito/private windows (title, domain,
  URL, page content).

An exclusion list lets you drop records matching chosen titles or
domains at ingest; excluded intervals keep only their time span so
coverage statistics stay honest.

## Where data is stored

Records are stored only in:

- your own Cloudflare account (Workers + D1), which you deploy and
  control; and
- your own Google Calendar, as activity blocks. An event can contain
  application and site names, project names, the first line of a
  Claude Code prompt, media titles, text derived from a window or tab
  title, and audio labels or transcripts if you send them. Anyone you
  share that calendar with can read these, so keep it unshared.

The Android app also reads your calendar, sleep, photos, calls and steps
to show a daily report. Photos, calls and steps are read on the phone and
never uploaded. Calendar and sleep events are read from Google Calendar
through your own Worker, which does not store them; the phone sends it the
calendars' ids.

If you connect a Google Doc, the Android app reads that one file,
comments included, and writes the ticked lines of a day into it when you
press the button. Photos are never written; calls, steps, place names and
sleep can be. Whoever can open the document can read them. The text goes
between the phone and Google only, not through the Worker. The permission
is kept on the phone, encrypted, and not stored by the Worker.

No data is sent to the project author or to any third-party server, with
one exception: to name a new place, the Android app sends its coordinates
once to Android's address lookup, run by Google.
The Google Calendar integration uses OAuth with the
`calendar.events.owned` scope to read and write calendars you own; the
refresh token is stored as a secret in your own Cloudflare Worker.

## Sharing and sale

Data is never shared with or sold to third parties by this software.
Any sharing is governed by the accounts you deploy into (Cloudflare
and Google) under their own policies.

## Access control and retention

Each device uses a write-only token; a leaked device token can inject
fake data for that device but cannot read history. A phone's
token can also read events of the calendars you own. A separate read
token controls reading records back. You control retention: raw
records live in your D1 database and can be deleted by you at any
time (raw phone events are pruned automatically after 180 days), and calendar blocks can be deleted from your Google Calendar.

## Changes

Changes to this policy will be published in this repository.
