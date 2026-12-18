# Claude Code hooks + JSONL harvest

DESIGN.md §11 step 7: project-level Claude Code activity and passive
(Claude-running) time, sent to the activity-log Worker ingest endpoint
in the common record schema (§3).

Two pieces, both Python 3 standard library only (Windows and Mac):

- `claude_activity_hook.py` — invoked by Claude Code hooks
  `UserPromptSubmit`, `SessionStart`, `SessionEnd`, `Stop`.
- `harvest_claude_logs.py` — backfill from `~/.claude/projects/**/*.jsonl`
  transcripts for periods before the hooks were installed.

## What gets recorded

| Event | Record |
|---|---|
| `UserPromptSubmit` | `kind: "prompt"` point event, `input_active: true`, `title` = prompt head |
| `Stop` | `kind: "session"`, `passive: true`, interval from the matching prompt to now (Claude-running time), inheriting its `title`. No matching prompt → point event |
| `SessionStart` / `SessionEnd` | `kind: "session"` point events |

All records: `source: "claude-hook"`, `app: "Claude Code"`,
`project` = basename of the session cwd, `meta: {event, session_id}`.

**Privacy:** the only prompt text recorded is its first substantive
line, truncated to 60 characters, as the record `title` — slash
commands, shell escapes (`!...`), bare paths/URLs, and short
acknowledgements are skipped, so the calendar
label reads "Claude Code: <title>". The full prompt and the response
text are never recorded. Config `"capture_prompt_head": false` turns
title capture off entirely; `"exclude_patterns": ["password"]`
suppresses heads containing any listed substring (case-insensitive).
The same settings govern the harvester.

Reliability: the hook appends its record to
`~/.activity-log/claude-hook-queue.jsonl` first, then starts a detached
background flush that POSTs the queue (so Claude Code is never blocked
on the network, and `SessionEnd`'s short hook budget cannot lose the
record). If the POST fails, records stay queued and the next hook call
retries; the server deduplicates by `idempotency_key`. Missing config,
bad JSON, network failure — the hook always exits 0 and prints nothing.

## Install (per machine)

Device ids: `win-home`, `win-laptop`, `mac-home` (tokens in the
project `.secrets.env`, never commit them).

### Windows

1. Install Python 3 from python.org if `py -3 --version` fails
   (the `py` launcher is used so the Microsoft Store `python` stub
   cannot intercept the call; if you have no launcher but a real
   `python` on PATH, replace `py -3` with `python` in the snippet).
2. Copy the scripts:
   ```powershell
   New-Item -ItemType Directory -Force "$HOME\.activity-log"
   Copy-Item claude_activity_hook.py, harvest_claude_logs.py "$HOME\.activity-log\"
   ```
3. Create `%USERPROFILE%\.activity-log\claude-hooks.json` from
   `config.example.json`, with this machine's `device` and `token`.
4. Merge `settings-snippet.windows.json` into
   `%USERPROFILE%\.claude\settings.json` (create the file if absent;
   if a `hooks` key already exists, add the four event entries to it —
   do not replace existing hooks). The command uses `$HOME`, which
   expands in both Git Bash and PowerShell, the two shells Claude Code
   uses for hooks on Windows.

### Mac

1. Check `python3 --version` (Xcode Command Line Tools provide it).
2. Copy the scripts:
   ```sh
   mkdir -p ~/.activity-log
   cp claude_activity_hook.py harvest_claude_logs.py ~/.activity-log/
   ```
3. Create `~/.activity-log/claude-hooks.json` from
   `config.example.json`, with `device: "mac-home"` and its token.
   `chmod 600 ~/.activity-log/claude-hooks.json`
4. Merge `settings-snippet.mac.json` into `~/.claude/settings.json`
   the same way as on Windows.

### Verify

```sh
python3 ~/.activity-log/claude_activity_hook.py --check
# config ok: device=win-home endpoint=https://activity.example.workers.dev/ingest
```

Then start Claude Code, send one prompt, and check
`~/.activity-log/claude-hook-queue.jsonl` is empty (flushed). Records
are visible via `GET /records?device=<device>` with the read token.

Config search order: `$ACTIVITY_LOG_CLAUDE_CONFIG`,
`~/.activity-log/claude-hooks.json`, then `claude-hooks.json` next to
the script. Set `endpoint` to your own Worker's `/ingest` URL (the
built-in default is only a placeholder). Optional config fields:
`timeout_seconds` (default 5), `sync` (flush inline instead of
detaching; for debugging).

## cleanupPeriodDays

Claude Code deletes session transcripts older than
`cleanupPeriodDays` (top-level key in `~/.claude/settings.json`,
**default 30 days**, minimum 1; `0` is rejected). Both settings
snippets set `"cleanupPeriodDays": 3650` so transcripts survive for
harvesting. If your settings already define it, keep the larger value.
Raising it only protects transcripts from now on; already-deleted
sessions are gone (see `--include-history` below for partial recovery).

## Harvesting past sessions

```sh
# Preview (no config needed, nothing sent):
python3 ~/.activity-log/harvest_claude_logs.py --dry-run --since 2026-11-01

# Send:
python3 ~/.activity-log/harvest_claude_logs.py --since 2026-11-01
```

Each record is one session **segment**: first-to-last transcript
timestamp, split wherever entries are more than `--gap-minutes`
(default 30) apart. The span includes thinking/reading/idle gaps
inside the segment — it is session presence, not measured active
time, and says so in `meta` (`harvest: true`,
`span_basis: "first_last_timestamp"`). `passive: false`,
`source: "log-harvest"`. Subagent transcripts are skipped (they belong
to the parent session). Re-running is safe: idempotency keys cover
segment start+end, so unchanged transcripts insert nothing twice.

`~/.claude/history.jsonl` is **not** harvested by default: its prompt
timestamps duplicate the transcripts, and each line contains the
prompt text. `--include-history` additionally emits prompt point
events from it (timestamp + project + prompt head) — useful
for sessions whose transcripts cleanup already deleted.

Where hooks were running, harvest spans overlap hook records by
design; harvest is backfill, hooks are the finer-grained truth.
Each segment record carries `title` = head of the first substantive
user prompt in the segment. Re-running the harvest after updating
also backfills titles onto records sent before title capture
existed, and replaces old trivial titles (`/exit`, `!build.sh`, a
bare path): the Worker fills a null title on re-ingest (same
idempotency key), lets a substantive title replace a trivial one,
and never overwrites a substantive stored title.

## Tests

```sh
cd claude-hooks
python3 -m unittest test_claude_hooks -v
```

Covers payload building (prompt head only, opt-out and exclude
patterns), prompt→Stop pairing across concurrent sessions,
queue flush failure/retry, and harvest parsing on fixture JSONL.

## Troubleshooting

- **Nothing arrives, queue grows:** run
  `python3 ~/.activity-log/claude_activity_hook.py --flush; echo $?`
  (0 = flushed). Nonzero usually means wrong device/token pair (401)
  or no network; the queue is kept either way.
- **`--check` says no usable config:** the JSON is missing, malformed,
  or lacks `device`/`token`. The hook silently does nothing until
  this passes — by design, so a broken config never breaks Claude Code.
- **Hook not firing at all:** confirm the four events are in
  `~/.claude/settings.json` (user settings, not a project file) and
  that `py -3 --version` / `python3 --version` works in a fresh shell.
  Claude Code's `/hooks` command lists registered hooks.
- **Stop intervals missing, only point events:** the prompt state file
  `~/.activity-log/claude-hook-state.json` was deleted or the prompt
  happened before install. It self-heals from the next prompt.
- **Duplicate-looking spans after harvest:** expected overlap between
  `log-harvest` spans and `claude-hook` records; see above.
