#!/usr/bin/env python3
# Copyright 2026 Fialuxe
# SPDX-License-Identifier: Apache-2.0

"""Harvests past Claude Code session spans from local JSONL transcripts.

Scans ~/.claude/projects/**/*.jsonl (skipping subagents/ transcripts,
whose entries belong to the parent session) and emits one record per
session segment in the common ingest schema (DESIGN.md section 3),
source "log-harvest", kind "session", passive true (detail layer).

What a record means, honestly: the span from the first to the last
timestamped transcript entry of a segment. A segment is split wherever
consecutive entries are more than --gap-minutes apart (default 30, the
working-sphere boundary in DESIGN.md section 7), so an overnight-idle
session does not become one giant span. Within a segment the span
still includes thinking/reading/idle gaps between entries; it is
session presence, not measured active time. meta.harvest is true and
meta.span_basis says "first_last_timestamp" so downstream blocking can
treat these spans accordingly. This is backfill for periods before the
hooks were installed (or while they were broken); where hooks ran, the
hook records are the finer-grained truth and harvest spans overlap
them by design.

Privacy: timestamp, cwd, sessionId, entry type, the first
substantive line of each user prompt (60 chars; title + capped
prompt list) and edited/read file basenames are read into
meta.context for
daily-report-grade records; slash commands, shell escapes, bare
paths/URLs, and short acknowledgements are skipped, so a segment is
titled by its first real request. Full prompt and response content
are never copied into a record. The config's capture_prompt_head /
exclude_patterns / exclude_projects settings apply exactly as in
the hook (excluded projects produce no records), so re-running
the harvest backfills titles onto records sent before title capture
existed and replaces old trivial titles (the Worker fills a null
title on re-ingest and lets a substantive title replace a trivial
one, never the reverse).

history.jsonl (~/.claude/history.jsonl) is not harvested by default:
its prompt timestamps duplicate what hooks/transcripts already give,
and each line carries the prompt text. Pass --include-history to
additionally emit prompt point events from it (timestamp, project,
and prompt head only), e.g. for sessions whose
transcripts were already deleted by cleanupPeriodDays.

Idempotency keys include both segment start and end, so re-running
over unchanged transcripts inserts nothing twice, while a session that
grew since the last harvest produces a new, longer segment record
(the block algorithm merges the overlap).

Usage:
  harvest_claude_logs.py --dry-run [--since YYYY-MM-DD]
  harvest_claude_logs.py [--since YYYY-MM-DD] [--root DIR]
                         [--gap-minutes N] [--include-history]
                         [--config PATH]

Config is the same file the hook script uses (device/token/endpoint).
--dry-run needs no config and prints records as JSON lines to stdout
(summary to stderr); it never POSTs. A failed POST exits nonzero and
nothing is queued locally -- re-running is safe by idempotency.
"""

from __future__ import annotations

import argparse
import datetime
import json
import os
import sys
from collections import Counter
from pathlib import Path
from typing import Any

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import claude_activity_hook as hook  # noqa: E402

SOURCE = "log-harvest"


def parse_entry_timestamp(value: Any) -> datetime.datetime | None:
    """Parses a transcript timestamp: ISO string or epoch milliseconds."""
    if isinstance(value, (int, float)) and value > 0:
        # history.jsonl uses epoch ms; tolerate epoch seconds too.
        seconds = value / 1000.0 if value > 1e11 else float(value)
        return datetime.datetime.fromtimestamp(
            seconds, tz=datetime.timezone.utc).astimezone()
    parsed = hook.parse_iso(value)
    return parsed.astimezone() if parsed is not None else None


def user_prompt_text(entry: dict[str, Any]) -> str | None:
    """Returns the text of a transcript user entry, or None.

    Handles both content shapes: a plain string, and a list of blocks
    (only {"type": "text"} blocks count; tool_result blocks are not
    prompts). Meta entries are not prompts either.
    """
    if entry.get("type") != "user" or entry.get("isMeta"):
        return None
    message = entry.get("message")
    if not isinstance(message, dict):
        return None
    content = message.get("content")
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        texts = [block.get("text") for block in content
                 if isinstance(block, dict)
                 and block.get("type") == "text"
                 and isinstance(block.get("text"), str)]
        return "\n".join(texts) if texts else None
    return None


def touched_file(entry: dict[str, Any],
                 config: dict[str, Any]) -> str | None:
    """File basename touched by an assistant entry, or None.

    Tool names and command text are deliberately not captured:
    the record answers when, who, and what (cwd/project, prompts,
    files), not how the agent worked.
    """
    message = entry.get("message")
    if entry.get("type") != "assistant" or not isinstance(message, dict):
        return None
    content = message.get("content")
    if not isinstance(content, list):
        return None
    for block in content:
        if not (isinstance(block, dict)
                and block.get("type") == "tool_use"):
            continue
        inp = block.get("input") or {}
        if not isinstance(inp, dict):
            continue
        for key in ("file_path", "path", "notebook_path"):
            value = inp.get(key)
            if isinstance(value, str) and value:
                file_name = hook.project_name(value)
                if file_name and hook.clean_context_text(
                        file_name, config, 80):
                    return file_name
    return None


def scan_transcripts(root: Path,
                     config: dict[str, Any] | None = None) -> dict[str, dict[str, Any]]:
    """Collects per-session entry timestamps and cwd from transcripts.

    Args:
        root: The ~/.claude/projects directory (or a fixture stand-in).

    Returns:
        Mapping session_id -> {timestamps: sorted list, cwd: str|None,
        entry_count: int, user_entry_count: int,
        prompts: [(moment, text)] sorted}. Corrupt lines and
        entries without a parseable timestamp are skipped.
    """
    sessions: dict[str, dict[str, Any]] = {}
    if not root.is_dir():
        return sessions
    for path in sorted(root.rglob("*.jsonl")):
        if "subagents" in path.parts:
            continue
        fallback_id = path.stem
        cwd_counts: Counter = Counter()
        file_session_ids = set()
        try:
            lines = path.read_text(
                encoding="utf-8", errors="replace").splitlines()
        except OSError:
            continue
        for line in lines:
            line = line.strip()
            if not line:
                continue
            try:
                entry = json.loads(line)
            except ValueError:
                continue
            if not isinstance(entry, dict):
                continue
            moment = parse_entry_timestamp(entry.get("timestamp"))
            if moment is None:
                continue
            session_id = entry.get("sessionId") or entry.get("session_id")
            if not isinstance(session_id, str) or not session_id:
                session_id = fallback_id
            file_session_ids.add(session_id)
            session = sessions.setdefault(session_id, {
                "timestamps": [],
                "cwd_counts": Counter(),
                "entry_count": 0,
                "user_entry_count": 0,
                "prompts": [],
                "files": [],
            })
            session["timestamps"].append(moment)
            session["entry_count"] += 1
            if entry.get("type") == "user":
                session["user_entry_count"] += 1
                text = user_prompt_text(entry)
                if text:
                    session["prompts"].append((moment, text))
            file_name = touched_file(entry, config or {})
            if file_name:
                session["files"].append((moment, file_name))
            cwd = entry.get("cwd")
            if isinstance(cwd, str) and cwd:
                session["cwd_counts"][cwd] += 1
                cwd_counts[cwd] += 1
    for session in sessions.values():
        session["timestamps"].sort()
        session["prompts"].sort(key=lambda item: item[0])
        session["files"].sort(key=lambda item: item[0])
        counts = session.pop("cwd_counts")
        session["cwd"] = counts.most_common(1)[0][0] if counts else None
    return sessions


def segment_timestamps(
    timestamps: list[datetime.datetime], gap: datetime.timedelta
) -> list[list[datetime.datetime]]:
    """Splits sorted timestamps into segments at gaps larger than `gap`."""
    segments: list[list[datetime.datetime]] = []
    for moment in timestamps:
        if segments and moment - segments[-1][-1] <= gap:
            segments[-1].append(moment)
        else:
            segments.append([moment])
    return segments


def session_records(
    device: str,
    sessions: dict[str, dict[str, Any]],
    gap_minutes: float,
    since: datetime.datetime | None,
    config: dict[str, Any] | None = None,
) -> list[dict[str, Any]]:
    """Builds one span record per session segment.

    Args:
        device: Device id stamped on every record.
        sessions: Output of scan_transcripts().
        gap_minutes: Idle gap that splits a session into segments.
        since: Drop segments ending before this moment (None = keep all).
        config: Hook config for prompt-head capture settings; capture
            defaults on when omitted.

    Returns:
        Records sorted by start time.
    """
    gap = datetime.timedelta(minutes=gap_minutes)
    records = []
    for session_id, session in sessions.items():
        project = hook.project_name(session.get("cwd"))
        if hook.is_excluded_project(
                config or {}, project, session.get("cwd")):
            continue
        segments = segment_timestamps(session["timestamps"], gap)
        for index, segment in enumerate(segments):
            start, end = segment[0], segment[-1]
            if since is not None and end < since:
                continue
            meta = {
                "harvest": True,
                "session_id": session_id,
                "span_basis": "first_last_timestamp",
                "segment_index": index,
                "segment_entry_count": len(segment),
                "session_entry_count": session["entry_count"],
                "session_user_entry_count": session["user_entry_count"],
            }
            heads = []
            for moment, text in session.get("prompts", []):
                if start <= moment <= end:
                    head = hook.prompt_head(text, config or {})
                    if head and head not in heads:
                        heads.append(head)
            title = heads[0] if heads else None
            files = [file_name
                     for moment, file_name in session.get("files", [])
                     if start <= moment <= end]
            context = hook.make_context(
                session.get("cwd"), heads, files)
            if context:
                meta["context"] = context
            record = hook.make_record(
                device, "session", start, end, project,
                passive=True, input_active=False, meta=meta,
                idempotency_key="%s:log-harvest:%s:%s:%s" % (
                    device, session_id,
                    hook.isoformat(start), hook.isoformat(end)),
                title=title,
            )
            record["source"] = SOURCE
            records.append(record)
    records.sort(key=lambda r: r["start"])
    return records


def history_records(
    device: str,
    history_path: Path,
    since: datetime.datetime | None,
    config: dict[str, Any] | None = None,
) -> list[dict[str, Any]]:
    """Builds prompt point records from history.jsonl.

    Only the timestamp, project path, sessionId, and the prompt head
    (first line of display, truncated) are used; pastedContents and
    the rest of the prompt text are ignored.

    Args:
        device: Device ID for the records.
        history_path: Claude Code's history.jsonl.
        since: Skip entries before this time; None keeps all.

    Returns:
        Point records (start == end) sorted by start; empty if the file
        cannot be read.
    """
    records = []
    try:
        lines = history_path.read_text(
            encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return records
    for line in lines:
        line = line.strip()
        if not line:
            continue
        try:
            entry = json.loads(line)
        except ValueError:
            continue
        if not isinstance(entry, dict):
            continue
        moment = parse_entry_timestamp(entry.get("timestamp"))
        if moment is None or (since is not None and moment < since):
            continue
        session_id = entry.get("sessionId") or entry.get("session_id")
        if not isinstance(session_id, str) or not session_id:
            session_id = "unknown"
        if hook.is_excluded_project(
                config or {},
                hook.project_name(entry.get("project")),
                entry.get("project")
                if isinstance(entry.get("project"), str) else None):
            continue
        record = hook.make_record(
            device, "prompt", moment, moment,
            hook.project_name(entry.get("project")),
            passive=False, input_active=True,
            meta={"harvest": True, "history": True,
                  "session_id": session_id,
                  **({"context": ctx} if (ctx := hook.make_context(
                      entry.get("project"),
                      [h] if (h := hook.prompt_head(
                          entry.get("display"), config or {})) else []))
                     else {})},
            idempotency_key="%s:log-harvest:history:%s:%s" % (
                device, session_id, hook.isoformat(moment)),
            title=hook.prompt_head(entry.get("display"), config or {}),
        )
        record["source"] = SOURCE
        records.append(record)
    records.sort(key=lambda r: r["start"])
    return records


def parse_since(text: str | None) -> datetime.datetime | None:
    """Parses --since YYYY-MM-DD as local midnight, or None."""
    if not text:
        return None
    day = datetime.date.fromisoformat(text)
    return datetime.datetime.combine(
        day, datetime.time.min).astimezone()


def main(argv: list[str]) -> int:
    """Entry point; see module docstring for usage."""
    parser = argparse.ArgumentParser(
        description="Harvest Claude Code session spans from JSONL logs.")
    parser.add_argument("--dry-run", action="store_true",
                        help="print records as JSON lines; do not POST")
    parser.add_argument("--since", metavar="YYYY-MM-DD",
                        help="only segments ending on/after this local date")
    parser.add_argument("--root", metavar="DIR",
                        help="projects dir (default ~/.claude/projects)")
    parser.add_argument("--history", metavar="FILE",
                        help="history.jsonl path "
                             "(default ~/.claude/history.jsonl)")
    parser.add_argument("--gap-minutes", type=float, default=30.0,
                        help="idle gap splitting segments (default 30)")
    parser.add_argument("--include-history", action="store_true",
                        help="also emit prompt points from history.jsonl")
    parser.add_argument("--config", metavar="PATH",
                        help="config file (default: hook config search)")
    args = parser.parse_args(argv)

    try:
        since = parse_since(args.since)
    except ValueError:
        parser.error("--since must be YYYY-MM-DD")

    if args.config:
        os.environ["ACTIVITY_LOG_CLAUDE_CONFIG"] = args.config
    config = hook.load_config()
    if config is None and not args.dry_run:
        print("no usable config found; create "
              "~/.activity-log/claude-hooks.json (see README.md), "
              "or use --dry-run", file=sys.stderr)
        return 1
    device = config["device"] if config else "dry-run"

    root = Path(args.root) if args.root else (
        Path.home() / ".claude" / "projects")
    sessions = scan_transcripts(root, config)
    records = session_records(device, sessions, args.gap_minutes, since, config)
    if args.include_history:
        history_path = Path(args.history) if args.history else (
            Path.home() / ".claude" / "history.jsonl")
        records += history_records(device, history_path, since, config)
        records.sort(key=lambda r: r["start"])

    print("scanned %d session(s) under %s; %d record(s)%s" % (
        len(sessions), root, len(records),
        " (dry run, nothing sent)" if args.dry_run else ""),
        file=sys.stderr)
    if args.dry_run:
        for record in records:
            print(json.dumps(record, ensure_ascii=False))
        return 0
    if not records:
        return 0
    if hook.post_records(config, records):
        print("posted %d record(s) for device %s"
              % (len(records), device), file=sys.stderr)
        return 0
    print("POST failed; nothing queued -- check endpoint/token and "
          "re-run (idempotent)", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
