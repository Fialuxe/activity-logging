#!/usr/bin/env python3
# Copyright 2026 Fialuxe
# SPDX-License-Identifier: Apache-2.0

"""Claude Code hook that records activity timestamps to the ingest Worker.

Registered for the UserPromptSubmit, SessionStart, SessionEnd, and Stop
hook events (see README.md). Each invocation reads the hook JSON object
from stdin, builds one record in the common ingest schema (DESIGN.md
section 3), appends it to a local JSONL queue, and starts a detached
background flush that POSTs the queue to the Worker. Appending before
sending means a killed hook (SessionEnd hooks share a 1.5-second budget)
or a failed POST never loses the record: the next hook call flushes it,
and the server deduplicates by idempotency_key.

Privacy (DESIGN.md section 9): only the first substantive line of a
prompt, truncated to 60 characters, is recorded as the record title,
plus daily-report context in meta.context (cwd, substantive prompt
heads capped at 12, and in the harvester touched file basenames).
When/how long is the block time, who is the device/agent, and what
is cwd/project + prompts + files; tool names and commands are not
recorded.
The first sentence of Claude's last reply (60 characters) is kept as
meta.context.result: what came of the work, at no cost in tokens. No
other prompt/response text is; exclude_patterns and secret-like
redaction apply to every context string.
(the calendar label "Claude Code: <title>"). Slash commands, shell
escapes, bare paths/URLs, and short acknowledgements are skipped, so
a session that starts with "/exit" or "!build.sh" is titled by its
first real request instead. Set "capture_result": false in the config
to record nothing of the replies, "capture_prompt_head": false to
record no text at all, and "exclude_patterns"
(a list of substrings, case-insensitive) to suppress heads containing
any of them.

Failure policy: this script must never break or visibly slow Claude
Code. Every error is swallowed, nothing is printed in hook mode, and the
exit code is always 0. A missing or invalid config is a silent no-op.

Config (JSON), searched in this order:
  1. $ACTIVITY_LOG_CLAUDE_CONFIG (explicit path; mainly for tests)
  2. ~/.activity-log/claude-hooks.json
  3. claude-hooks.json next to this script
Fields: device (required), token (required), endpoint (your Worker's
/ingest URL; the built-in default is only a placeholder, so set it),
timeout_seconds (optional),
capture_prompt_head (optional bool, default true),
capture_result (optional bool, default true),
exclude_patterns (optional list of substrings suppressing the head),
exclude_projects (optional list of substrings; a session whose
project name or cwd contains any of them, case-insensitive, is not
recorded at all -- for automated/batch Claude runs that would flood
the calendar; default empty, nothing excluded),
sync (optional bool; when true, flush inline instead of detaching --
used by tests and manual verification).

SessionStart/SessionEnd emit no record: they only seed/drop the
per-session state (first-seen project/cwd, last substantive title).
Point records for them formed standalone 0-minute calendar blocks,
and the prompt point + Stop interval already carry the work.

State and queue live in ~/.activity-log/ regardless of config location:
  claude-hook-state.json   per-session pending prompt start times
  claude-hook-queue.jsonl  records not yet accepted by the Worker

Manual modes (not used by Claude Code):
  --flush   Flush the queue synchronously; exit 0/1 by result.
  --check   Print whether a usable config was found (never the token).
"""

from __future__ import annotations

import contextlib
import datetime
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request
from collections.abc import Iterator
from pathlib import Path
from typing import Any

DEFAULT_ENDPOINT = "https://activity.example.workers.dev/ingest"
APP_NAME = "Claude Code"
SOURCE = "claude-hook"
SCHEMA_VERSION = 1
MAX_BATCH = 500  # Worker limit per /ingest request.
STATE_MAX_AGE_SECONDS = 7 * 24 * 3600
# Entries now survive Stop (identity/title retained for the next
# turn), so the cap must absorb automated-session floods whose
# SessionEnd may never fire without evicting a live session.
STATE_MAX_ENTRIES = 1000


LAST_RUN = "claude-hook-last-run.txt"


def state_dir() -> Path:
    """Returns the directory holding config, state, and queue files."""
    return Path.home() / ".activity-log"


def config_candidates() -> list[Path]:
    """Returns config file paths in search order."""
    candidates = []
    env_path = os.environ.get("ACTIVITY_LOG_CLAUDE_CONFIG")
    if env_path:
        candidates.append(Path(env_path))
    candidates.append(state_dir() / "claude-hooks.json")
    candidates.append(Path(__file__).resolve().parent / "claude-hooks.json")
    return candidates


def load_config() -> dict[str, Any] | None:
    """Loads and validates the config, or returns None if unusable.

    A config is usable only with non-empty string ``device`` and
    ``token`` fields. ``endpoint`` falls back to DEFAULT_ENDPOINT, a
    placeholder; real configs set it to their own Worker.

    Returns:
        The normalized config dict, or None if no candidate file holds
        a usable config.
    """
    for path in config_candidates():
        try:
            with open(path, "r", encoding="utf-8") as f:
                config = json.load(f)
        except (OSError, ValueError):
            continue
        if not isinstance(config, dict):
            continue
        device = config.get("device")
        token = config.get("token")
        if not (isinstance(device, str) and device):
            continue
        if not (isinstance(token, str) and token):
            continue
        endpoint = config.get("endpoint")
        if not (isinstance(endpoint, str) and endpoint):
            endpoint = DEFAULT_ENDPOINT
        timeout = config.get("timeout_seconds")
        if not (isinstance(timeout, (int, float)) and timeout > 0):
            timeout = 5.0
        return {
            "device": device,
            "token": token,
            "endpoint": endpoint,
            "timeout_seconds": float(timeout),
            "sync": bool(config.get("sync")),
            "capture_prompt_head":
                config.get("capture_prompt_head") is not False,
            "capture_result": config.get("capture_result") is not False,
            "exclude_patterns": [
                pattern for pattern in
                (config.get("exclude_patterns") or [])
                if isinstance(pattern, str) and pattern],
            "exclude_projects": [
                pattern for pattern in
                (config.get("exclude_projects") or [])
                if isinstance(pattern, str) and pattern],
        }
    return None


def project_name(cwd: Any) -> str | None:
    """Returns the basename of a cwd path, handling / and \\ separators.

    Args:
        cwd: The hook payload's cwd value (may be missing or not a str).

    Returns:
        The last path component, or None if there is none.
    """
    if not isinstance(cwd, str) or not cwd.strip():
        return None
    parts = [p for p in cwd.replace("\\", "/").split("/") if p]
    return parts[-1] if parts else None


def is_excluded_project(config: dict[str, Any],
                        project: str | None,
                        cwd: str | None) -> bool:
    """Returns True when exclude_projects matches project or cwd.

    Case-insensitive substring match against either value, so one
    entry can name a project ("judge-batch") or a path fragment
    ("automation/"). Default (no config) excludes nothing: which
    automated sessions count as activity is the user's choice, not
    hardcoded here.
    """
    patterns = config.get("exclude_projects") or []
    if not patterns:
        return False
    haystacks = [value.lower() for value in (project, cwd)
                 if isinstance(value, str) and value]
    return any(pattern.lower() in haystack
               for pattern in patterns
               if isinstance(pattern, str) and pattern
               for haystack in haystacks)


PROMPT_HEAD_MAX_CHARS = 60

# Lines that say nothing about what the session was for. A prompt made
# only of these gets no title, and the harvest moves on to the next
# prompt in the segment, so the session is titled by its first
# substantive request. The Worker mirrors this judgement when
# deciding whether a re-harvest may replace an old trivial title.
_TRIVIAL_ACKS = {
    "ok", "okay", "yes", "no", "y", "n", "thanks", "thank you",
    "continue",
    "はい", "うん", "おけ", "了解", "りょうかい", "ありがとう",
    "ありがとうございます", "お願いします", "おねがいします",
    "やって", "続けて", "つづけて",
}
_SLASH_COMMAND_RE = re.compile(r"^/[A-Za-z][\w-]*(\s+\S.*)?$")
_BARE_PATH_RE = re.compile(
    r"^(?:/|~/|\./|\.\./|[A-Za-z]:[\\/])\S*$")
_BARE_URL_RE = re.compile(r"^https?://\S+$")
_BARE_FILE_RE = re.compile(r"^[\w.-]+\.[A-Za-z0-9]{1,8}$")
# Injected/system heads that are not the user's request
# (2026-12-20/22 live records: "[Subagent hand-back]..." and
# usage-limit reset notices titled calendar blocks). Bracketed
# tags match by tag name only, so "[bug] fix the login" stays
# substantive. Mirrors isTrivialTitle in worker/blocks.js and
# worker/index.js; keep all three in step.
_INJECTED_TITLE_RE = re.compile(
    r"^(?:\[(?:subagent[^\]]*|request interrupted[^\]]*|"
    r"system[^\]]*|task notification[^\]]*|"
    r"local command[^\]]*|command[^\]]*|image[^\]]*|"
    r"screenshot[^\]]*|interrupted[^\]]*)\]|"
    r"your (?:claude\.ai )?(?:usage )?limit "
    r"(?:has reset|will reset|resets)\b|"
    r"you(?:'ve| have) (?:hit|reached) your (?:usage )?limit\b|"
    r"this session is being continued from a previous "
    r"conversation\b|"
    r"caveat: the messages below were generated by the user "
    r"while running local commands\b)",
    re.IGNORECASE)
# Injected prompts whose following lines are also not the user's
# words (subagent results, compaction summaries, limit notices):
# prompt_head gives up on the whole prompt instead of titling the
# session by the injected body. Interrupt/image markers are only
# skipped lines -- real text may follow them in the same prompt.
_INJECTED_PROMPT_RE = re.compile(
    r"^(?:\[(?:subagent[^\]]*|system[^\]]*|"
    r"task notification[^\]]*)\]|"
    r"your (?:claude\.ai )?(?:usage )?limit "
    r"(?:has reset|will reset|resets)\b|"
    r"you(?:'ve| have) (?:hit|reached) your (?:usage )?limit\b|"
    r"this session is being continued from a previous "
    r"conversation\b|"
    r"caveat: the messages below were generated by the user "
    r"while running local commands\b)",
    re.IGNORECASE)


def is_trivial_title(line: str) -> bool:
    """Returns True for a line that cannot title a session.

    Covers injected markup ("<...") and system notices
    ("[Subagent hand-back]...", usage-limit resets), slash
    commands ("/exit", "/model opus"), shell escapes
    ("!build.sh"), bare paths and URLs, bare filenames, and
    short acknowledgements ("ok", "はい", "continue").

    Args:
        line: One stripped prompt line.

    Returns:
        True if the line should be skipped as a title.
    """
    if not line or line.startswith("<") or line.startswith("!"):
        return True
    if _INJECTED_TITLE_RE.match(line):
        return True
    if _SLASH_COMMAND_RE.match(line) or _BARE_PATH_RE.match(line):
        return True
    if _BARE_URL_RE.match(line) or _BARE_FILE_RE.match(line):
        return True
    normalized = line.strip("。.!！?？、, 　").lower()
    if normalized in _TRIVIAL_ACKS or len(normalized) <= 2:
        return True
    return False


def prompt_head(text: Any, config: dict[str, Any]) -> str | None:
    """Returns the record title for a prompt, or None.

    The title is the first substantive line (see is_trivial_title),
    stripped and truncated to 60 characters. Returns None when
    capture is disabled, the text is not a usable string, every line
    is trivial, or an exclude pattern matches the chosen line
    (case-insensitive substring).

    Args:
        text: Prompt text (hook payload or transcript content).
        config: Validated config from load_config().

    Returns:
        The head line, or None to record no title.
    """
    if not config.get("capture_prompt_head", True):
        return None
    if not isinstance(text, str):
        return None
    head = None
    for line in text.splitlines():
        stripped = line.strip()
        if not stripped:
            continue
        if _INJECTED_PROMPT_RE.match(stripped):
            # The whole prompt is injected (subagent hand-back,
            # limit notice, compaction summary); its body must not
            # become the title either.
            return None
        if not is_trivial_title(stripped):
            head = stripped
            break
    if not head:
        return None
    lowered = head.lower()
    for pattern in config.get("exclude_patterns") or []:
        if pattern.lower() in lowered:
            return None
    return head[:PROMPT_HEAD_MAX_CHARS]


CONTEXT_MAX_PROMPTS = 12
CONTEXT_MAX_FILES = 20
_SECRET_RE = re.compile(
    r"(?i)(token|password|passwd|secret|api[_-]?key|authorization)"
    r"(\s*[:=]\s*|\s+)(\S+)")
_BEARER_RE = re.compile(r"(?i)bearer\s+\S+")


def clean_context_text(text: Any, config: dict[str, Any],
                       max_chars: int = 80) -> str | None:
    """One-line context string, exclude-checked and secret-redacted."""
    if not config.get("capture_prompt_head", True):
        return None
    if not isinstance(text, str):
        return None
    line = " ".join(text.split())
    if not line:
        return None
    lowered = line.lower()
    for pattern in config.get("exclude_patterns") or []:
        if pattern.lower() in lowered:
            return None
    line = _BEARER_RE.sub("Bearer [redacted]", line)
    line = _SECRET_RE.sub(r"\1\2[redacted]", line)
    return line[:max_chars]


_FENCE_RE = re.compile(r"^\s*(```|~~~)")
# Headings, tables, quotes and rules frame a reply; they do not say
# what came of the work.
_NOT_PROSE_RE = re.compile(r"^(#|\||>|<|[-*_=]{3,}\s*$)")
_LIST_MARK_RE = re.compile(r"^(?:[-*+]|\d+[.)])\s+")
_LINK_RE = re.compile(r"!?\[([^\]]*)\]\([^)]*\)")
_SENTENCE_RE = re.compile(r"^.*?(?:[。！？]|[.!?](?=\s|$))")


def result_head(text: Any, config: dict[str, Any]) -> str | None:
    """First sentence of a reply that states something, or None.

    Markdown is removed. Questions to the user and bare
    acknowledgements are passed over: they are not results.
    """
    if not config.get("capture_result", True) or not isinstance(text, str):
        return None
    fenced = False
    for line in text.splitlines():
        if _FENCE_RE.match(line):
            fenced = not fenced
            continue
        line = line.strip()
        if fenced or not line or _NOT_PROSE_RE.match(line):
            continue
        line = _LINK_RE.sub(r"\1", _LIST_MARK_RE.sub("", line))
        line = re.sub(r"\*\*|__|`", "", line).strip()
        found = _SENTENCE_RE.match(line)
        sentence = (found.group(0) if found else line).strip()
        if sentence.endswith(("?", "？", ":", "：")) or \
                is_trivial_title(sentence):
            continue
        return clean_context_text(
            sentence.rstrip("。"), config, PROMPT_HEAD_MAX_CHARS)
    return None


def make_context(cwd: Any, prompts: list[str],
                 files: list[str] | None = None) -> dict[str, Any]:
    """Daily-report context dict; empty fields omitted."""
    context: dict[str, Any] = {}
    if isinstance(cwd, str) and cwd:
        context["cwd"] = cwd
    seen: list[str] = []
    for head in prompts:
        if head and head not in seen:
            seen.append(head)
    if seen:
        context["prompts"] = seen[:CONTEXT_MAX_PROMPTS]
        context["prompt_count"] = len(seen)
    if files:
        uniq = []
        for name in files:
            if name and name not in uniq:
                uniq.append(name)
        context["files"] = uniq[:CONTEXT_MAX_FILES]
    return context


def isoformat(moment: datetime.datetime) -> str:
    """Formats an aware datetime as ISO 8601 with milliseconds and offset."""
    return moment.isoformat(timespec="milliseconds")


def parse_iso(text: Any) -> datetime.datetime | None:
    """Parses an ISO 8601 timestamp (accepting a trailing Z), or None."""
    if not isinstance(text, str):
        return None
    try:
        parsed = datetime.datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=datetime.timezone.utc)
    return parsed


def make_record(
    device: str,
    kind: str,
    start: datetime.datetime,
    end: datetime.datetime,
    project: str | None,
    passive: bool,
    input_active: bool,
    meta: dict[str, Any],
    idempotency_key: str,
    title: str | None = None,
) -> dict[str, Any]:
    """Builds one record in the common ingest schema (DESIGN.md section 3)."""
    record: dict[str, Any] = {
        "device": device,
        "source": SOURCE,
        "kind": kind,
        "start": isoformat(start),
        "end": isoformat(end),
        "app": APP_NAME,
        "input_active": input_active,
        "passive": passive,
        "schema_version": SCHEMA_VERSION,
        "idempotency_key": idempotency_key,
        "meta": meta,
    }
    if project:
        record["project"] = project
    if title:
        record["title"] = title
    return record


@contextlib.contextmanager
def file_lock(lock_path: Path, timeout: float = 0.5) -> Iterator[bool]:
    """Best-effort cross-process lock via O_EXCL lock file.

    Yields True if the lock was acquired. A lock older than 10 seconds is
    treated as stale (its owner was killed) and broken. On timeout the
    caller proceeds without the lock rather than blocking Claude Code;
    the worst case is a duplicated flush, which the server deduplicates.

    Args:
        lock_path: Lock file to create exclusively.
        timeout: Seconds to keep retrying before giving up.

    Yields:
        True if the lock was acquired, False on timeout.
    """
    deadline = time.monotonic() + timeout
    acquired = False
    while True:
        try:
            fd = os.open(str(lock_path), os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            os.close(fd)
            acquired = True
            break
        except FileExistsError:
            try:
                if time.time() - lock_path.stat().st_mtime > 10:
                    lock_path.unlink()
                    continue
            except OSError:
                pass
            if time.monotonic() >= deadline:
                break
            time.sleep(0.02)
        except OSError:
            break
    try:
        yield acquired
    finally:
        if acquired:
            with contextlib.suppress(OSError):
                lock_path.unlink()


def read_state(path: Path) -> dict[str, Any]:
    """Reads the per-session state dict; {} on any problem."""
    try:
        with open(path, "r", encoding="utf-8") as f:
            state = json.load(f)
        return state if isinstance(state, dict) else {}
    except (OSError, ValueError):
        return {}


def write_state(path: Path, state: dict[str, Any], now_ts: float) -> None:
    """Writes state atomically, pruning stale and excess entries."""
    fresh = {
        sid: entry
        for sid, entry in state.items()
        if isinstance(entry, dict)
        and now_ts - float(entry.get("updated_ts") or 0)
        < STATE_MAX_AGE_SECONDS
    }
    if len(fresh) > STATE_MAX_ENTRIES:
        newest = sorted(
            fresh.items(),
            key=lambda kv: float(kv[1].get("updated_ts") or 0),
            reverse=True,
        )[:STATE_MAX_ENTRIES]
        fresh = dict(newest)
    tmp = path.with_suffix(".tmp")
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(fresh, f)
    os.replace(str(tmp), str(path))


def build_record_for_event(
    config: dict[str, Any],
    payload: dict[str, Any],
    now: datetime.datetime,
    state_path: Path,
) -> dict[str, Any] | None:
    """Builds the record for one hook event, updating prompt state.

    Per-session state retains the first-seen project/cwd and the
    last substantive title for the whole session (2026-12-20 live
    records: cwd wandering into src/docs/hw fragmented one session
    into several projects, and a trailing trivial/image prompt
    overwrote the title so Stop emitted an empty title despite
    earlier substantive prompts).

    UserPromptSubmit records a prompt point event (title = this
    prompt's head only) and remembers the prompt time. Stop pairs
    with that remembered time to emit the Claude-running interval
    as passive time, titled by the last substantive prompt and
    labelled with the first-seen project; with no remembered
    prompt_start it emits nothing (a point record there only made
    standalone 0-minute blocks). SessionStart seeds state and
    SessionEnd drops it; neither emits a record, for the same
    reason -- the prompt point plus Stop interval already carry
    the work, and a session with no prompt is not activity.
    Sessions matching exclude_projects emit nothing. Unknown
    events produce no record.

    Args:
        config: Validated config from load_config().
        payload: Hook JSON from stdin (tolerant of missing fields).
        now: Event time (script start, local timezone aware).
        state_path: Path of the per-session state file.

    Returns:
        The record to queue, or None for an unhandled event.
    """
    event = payload.get("hook_event_name")
    if event not in ("UserPromptSubmit", "Stop", "SessionStart", "SessionEnd"):
        return None
    device = config["device"]
    session_id = payload.get("session_id")
    if not isinstance(session_id, str) or not session_id:
        session_id = "unknown"
    project = project_name(payload.get("cwd"))
    cwd = payload.get("cwd") if isinstance(payload.get("cwd"), str) else None
    meta: dict[str, Any] = {"event": event, "session_id": session_id}
    now_iso = isoformat(now)

    def retained_title(prior: dict[str, Any],
                       new_title: str | None) -> str | None:
        """Last substantive title: new head, else the remembered one.

        Legacy state written by older hooks may hold a trivial or
        injected title; fall back to the newest substantive prompt
        head instead of resurrecting it.
        """
        if new_title:
            return new_title
        prior_title = prior.get("title")
        if isinstance(prior_title, str) and prior_title and \
                not is_trivial_title(prior_title):
            return prior_title
        for head in reversed(prior.get("prompts") or []):
            if isinstance(head, str) and head and \
                    not is_trivial_title(head):
                return head
        return None

    if event == "SessionStart":
        if is_excluded_project(config, project, cwd):
            return None
        with file_lock(state_path.with_suffix(".lock")):
            state = read_state(state_path)
            prior = state.get(session_id)
            if isinstance(prior, dict) and prior:
                # Resume/compact restart: keep first-seen identity.
                prior["updated_ts"] = now.timestamp()
            else:
                state[session_id] = {
                    "prompt_start": None,
                    "project": project,
                    "cwd": cwd,
                    "title": None,
                    "prompts": [],
                    "updated_ts": now.timestamp(),
                }
            write_state(state_path, state, now.timestamp())
        return None

    if event == "SessionEnd":
        with file_lock(state_path.with_suffix(".lock")):
            state = read_state(state_path)
            if state.pop(session_id, None) is not None:
                write_state(state_path, state, now.timestamp())
        return None

    if event == "UserPromptSubmit":
        title = prompt_head(payload.get("prompt"), config)
        with file_lock(state_path.with_suffix(".lock")):
            state = read_state(state_path)
            prior = state.get(session_id) or {}
            if not isinstance(prior, dict):
                prior = {}
            first_project = prior.get("project") or project
            first_cwd = prior.get("cwd") or cwd
            prompts = [h for h in (prior.get("prompts") or [])
                       if isinstance(h, str) and h
                       and not is_trivial_title(h)]
            if title and title not in prompts:
                prompts.append(title)
            prompts = prompts[-CONTEXT_MAX_PROMPTS:]
            excluded = is_excluded_project(
                config, first_project, first_cwd)
            if excluded:
                # No record and no retained state: an excluded
                # automated flood must not evict live sessions.
                state.pop(session_id, None)
            else:
                state[session_id] = {
                    "prompt_start": now_iso,
                    "project": first_project,
                    "cwd": first_cwd,
                    "title": retained_title(prior, title),
                    "prompts": prompts,
                    "updated_ts": now.timestamp(),
                }
            write_state(state_path, state, now.timestamp())
        if excluded:
            return None
        context = make_context(first_cwd, prompts)
        if context:
            meta["context"] = context
        return make_record(
            device, "prompt", now, now, first_project,
            passive=False, input_active=True, meta=meta,
            idempotency_key="%s:claude-hook:%s:UserPromptSubmit:%s"
            % (device, session_id, now_iso),
            title=title,
        )

    # Stop.
    with file_lock(state_path.with_suffix(".lock")):
        state = read_state(state_path)
        entry = state.get(session_id)
        if not isinstance(entry, dict):
            return None
        prompt_start = parse_iso(entry.get("prompt_start"))
        first_project = entry.get("project") or project
        first_cwd = entry.get("cwd") or cwd
        prompts = [h for h in (entry.get("prompts") or [])
                   if isinstance(h, str) and h
                   and not is_trivial_title(h)]
        title = retained_title(entry, None)
        excluded = is_excluded_project(config, first_project, first_cwd)
        if excluded:
            state.pop(session_id, None)
        else:
            # Clear the pending prompt but retain identity/title
            # for the next turn; SessionEnd drops it.
            state[session_id] = {
                "prompt_start": None,
                "project": first_project,
                "cwd": first_cwd,
                "title": title,
                "prompts": prompts,
                "updated_ts": now.timestamp(),
            }
        write_state(state_path, state, now.timestamp())
    if excluded:
        return None
    if prompt_start is None or prompt_start > now:
        return None
    context = make_context(first_cwd, prompts)
    result = result_head(payload.get("last_assistant_message"), config)
    if result:
        context["result"] = result
    if context:
        meta["context"] = context
    return make_record(
        device, "session", prompt_start, now, first_project,
        passive=True, input_active=False, meta=meta,
        idempotency_key="%s:claude-hook:%s:Stop:%s"
        % (device, session_id, isoformat(prompt_start)),
        title=title,
    )


def append_to_queue(queue_path: Path, record: dict[str, Any]) -> None:
    """Appends one record as a JSON line to the queue file."""
    queue_path.parent.mkdir(parents=True, exist_ok=True)
    with open(queue_path, "a", encoding="utf-8") as f:
        f.write(json.dumps(record, ensure_ascii=False) + "\n")


def read_queue(queue_path: Path) -> list[dict[str, Any]]:
    """Reads queued records, skipping blank or corrupt lines."""
    records = []
    try:
        with open(queue_path, "r", encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    record = json.loads(line)
                except ValueError:
                    continue
                if isinstance(record, dict):
                    records.append(record)
    except OSError:
        pass
    return records


def post_records(
    config: dict[str, Any], records: list[dict[str, Any]]
) -> bool:
    """POSTs records to /ingest in batches; True iff all were accepted.

    Acceptance means an HTTP 2xx response. Per-record rejections inside
    a 2xx body are not retried: the Worker rejects malformed records
    individually precisely so one bad record cannot block a queue
    forever, and re-sending would never fix them.
    """
    for i in range(0, len(records), MAX_BATCH):
        batch = records[i:i + MAX_BATCH]
        body = json.dumps({
            "device": config["device"],
            "sent_at": isoformat(
                datetime.datetime.now(datetime.timezone.utc).astimezone()),
            "records": batch,
        }).encode("utf-8")
        request = urllib.request.Request(
            config["endpoint"],
            data=body,
            method="POST",
            headers={
                "Authorization": "Bearer " + config["token"],
                "Content-Type": "application/json",
                # Cloudflare rejects the default Python-urllib agent
                # (error 1010) before the Worker ever sees the request.
                "User-Agent": "activity-log-claude-hook/1.0",
            },
        )
        # One retry on connection-level failure: Cloudflare's edge
        # occasionally resets the connection after the Worker has
        # already inserted (observed 2026-12-18), and the retry is
        # safe because the server deduplicates by idempotency_key.
        for attempt in range(2):
            try:
                with urllib.request.urlopen(
                        request,
                        timeout=config["timeout_seconds"]) as response:
                    if not (200 <= response.status < 300):
                        return False
                    response.read()
                break
            except urllib.error.HTTPError:
                return False  # Definitive answer (401, 400, ...).
            except (urllib.error.URLError, OSError, ValueError):
                if attempt == 1:
                    return False
    return True


def flush_queue(config: dict[str, Any], queue_path: Path) -> bool:
    """POSTs queued records and removes the accepted ones from the queue.

    Records appended while the POST was in flight are preserved by
    re-reading the queue and removing only the sent idempotency keys.

    Args:
        config: Normalized config from load_config().
        queue_path: The JSONL queue file.

    Returns:
        True when the queue is empty afterwards; False if records remain
        or the queue lock could not be taken.
    """
    with file_lock(queue_path.with_suffix(".lock"), timeout=2.0) as locked:
        if not locked:
            return False
        records = read_queue(queue_path)
        if not records:
            return True
        if not post_records(config, records):
            return False
        sent_keys = {r.get("idempotency_key") for r in records}
        remaining = [
            r for r in read_queue(queue_path)
            if r.get("idempotency_key") not in sent_keys
        ]
        tmp = queue_path.with_suffix(".tmp")
        with open(tmp, "w", encoding="utf-8") as f:
            for record in remaining:
                f.write(json.dumps(record, ensure_ascii=False) + "\n")
        os.replace(str(tmp), str(queue_path))
        return not remaining


def spawn_background_flush() -> None:
    """Starts a detached copy of this script in --flush mode."""
    kwargs: dict[str, Any] = {
        "stdin": subprocess.DEVNULL,
        "stdout": subprocess.DEVNULL,
        "stderr": subprocess.DEVNULL,
        "close_fds": True,
    }
    if os.name == "nt":
        # Detach so the flush survives Claude Code exiting (SessionEnd).
        kwargs["creationflags"] = (
            getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
            | getattr(subprocess, "DETACHED_PROCESS", 0))
    else:
        kwargs["start_new_session"] = True
    subprocess.Popen(
        [sys.executable, os.path.abspath(__file__), "--flush"], **kwargs)


def note_run(outcome: str) -> None:
    """Leaves when the hook last ran and how it went, for --check."""
    with contextlib.suppress(OSError):
        (state_dir() / LAST_RUN).write_text("%s %s" % (
            datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"), outcome),
            encoding="utf-8")


def handle_hook_payload(payload: dict[str, Any]) -> None:
    """Processes one hook payload: queue its record, then flush."""
    config = load_config()
    if config is None:
        return
    now = datetime.datetime.now(datetime.timezone.utc).astimezone()
    directory = state_dir()
    directory.mkdir(parents=True, exist_ok=True)
    record = build_record_for_event(
        config, payload, now, directory / "claude-hook-state.json")
    queue_path = directory / "claude-hook-queue.jsonl"
    if record is not None:
        append_to_queue(queue_path, record)
    if config["sync"] or os.environ.get("ACTIVITY_LOG_HOOK_SYNC"):
        flush_queue(config, queue_path)
    else:
        spawn_background_flush()


def main(argv: list[str]) -> int:
    """Entry point. Hook mode always exits 0 and prints nothing."""
    if argv and argv[0] == "--flush":
        try:
            config = load_config()
            if config is None:
                return 1
            ok = flush_queue(
                config, state_dir() / "claude-hook-queue.jsonl")
            return 0 if ok else 1
        except Exception:
            return 1
    if argv and argv[0] == "--check":
        config = load_config()
        if config is None:
            print("no usable config found (searched: %s)"
                  % ", ".join(str(p) for p in config_candidates()))
            return 1
        print("config ok: device=%s endpoint=%s"
              % (config["device"], config["endpoint"]))
        try:
            print("last run by Claude Code:",
                  (state_dir() / LAST_RUN).read_text(encoding="utf-8"))
        except OSError:
            print("last run by Claude Code: never")
        queue_path = state_dir() / "claude-hook-queue.jsonl"
        waiting = len(read_queue(queue_path))
        sent = flush_queue(config, queue_path)
        print("waiting to be sent: %d%s" % (
            waiting, "" if not waiting else
            " -> sent" if sent else " -> the server did not take them"))
        return 0
    try:
        # The bytes, not sys.stdin: Windows would read them in the PC's
        # own code page, which cannot hold UTF-8 Japanese.
        raw = sys.stdin.buffer.read().decode("utf-8-sig", errors="replace")
        payload = json.loads(raw) if raw.strip() else {}
        if isinstance(payload, dict):
            handle_hook_payload(payload)
        note_run("ok")
    except Exception as error:
        note_run(type(error).__name__)  # Never break Claude Code.
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
