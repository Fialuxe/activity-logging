#!/usr/bin/env python3
# Copyright 2026 Fialuxe
# SPDX-License-Identifier: Apache-2.0
"""Import past Chrome browsing from the local History database.

The browser extension only records from the day it was configured.
This one-shot importer backfills earlier browsing from Chrome's own
History SQLite file (macOS default profile discovery, other OSes via
--history) and sends it through the normal /ingest endpoint as
source:"chrome-history" records, so the server folds them into the
same Browser blocks as extension records (DESIGN.md sections 3, 7).

How a visit becomes a record:
  - start = visits.visit_time (Chrome epoch microseconds).
  - dwell = visits.visit_duration when Chrome recorded one, else the
    gap to the next visit in the same profile, capped at
    --cap-minutes (default 30). The last visit of a profile uses
    --last-visit-seconds (default 60). Estimated dwell is flagged in
    meta.dwell_estimated; history cannot know when a tab lost focus,
    so treat these spans as approximate.
  - domain only, never the full URL (section 9 default); title
    truncated to 512 chars like the extension.
  - excluded patterns (default: 1password, plus --exclude) collapse
    to app:"excluded" with title/domain dropped, timing kept, the
    same as the extension. The server-side EXCLUDE_PATTERNS list
    applies on top at ingest.
  - non-http(s) visits (chrome://, file:, ...) are skipped.
  - visits shorter than --min-seconds (default 10, the server noise
    floor) are skipped.

No double registration:
  - idempotency_key is deterministic per profile + visit id + start,
    so re-running the importer inserts nothing twice (the server
    dedupes on the key; unchanged re-sends cost zero D1 writes).
  - with ACTIVITY_READ_TOKEN set, existing source:"browser-ext"
    intervals for the device are fetched first and any history visit
    overlapping one is skipped, so the extension's measured time is
    never duplicated by estimated history time. --skip-after ISO
    does the same by a fixed cutoff when no read token is available.

Usage (Mac):
  # 1. Dry run: counts only, nothing sent. Chrome may stay open;
  #    the History file is copied (with -wal/-shm) before reading.
  ACTIVITY_ENDPOINT=https://<your-worker>.workers.dev \
  ACTIVITY_DEVICE_TOKEN=<mac-home device token> \
  ACTIVITY_READ_TOKEN=<read token> \
    python3 scripts/chrome_history_import.py --days 90

  # 2. Send for real, then rebuild the affected days:
  ... python3 scripts/chrome_history_import.py --days 90 --send
  curl -X POST -H "Authorization: Bearer $ACTIVITY_READ_TOKEN" \
    "$ACTIVITY_ENDPOINT/run?date=YYYY-MM-DD"   # per imported day

Options: --profile NAME (repeatable; default: every profile with a
History file), --history PATH (explicit file, repeatable),
--since/--until ISO, --device (default mac-home), --exclude PATTERN
(repeatable), --cap-minutes, --min-seconds, --skip-after ISO,
--no-overlap-check, --send.
"""

import argparse
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import urllib.parse
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import urlparse

SOURCE = "chrome-history"
APP_BROWSER = "Browser"
APP_EXCLUDED = "excluded"
DEFAULT_EXCLUDE = ["1password"]
MAX_TITLE_CHARS = 512
BATCH_SIZE = 500
# Chrome timestamps are microseconds since 1601-01-01 UTC.
CHROME_EPOCH_OFFSET_US = 11644473600 * 1_000_000

MAC_CHROME_DIR = Path.home() / "Library/Application Support/Google/Chrome"


def chrome_time_to_ms(us):
    """Chrome epoch microseconds -> Unix epoch milliseconds."""
    return (us - CHROME_EPOCH_OFFSET_US) // 1000


def parse_iso_ms(text):
    """ISO 8601 (offset required if not Z) -> epoch ms, or None."""
    if not text:
        return None
    try:
        dt = datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return int(dt.timestamp() * 1000)


def domain_of(url):
    """Lowercase hostname for http/https URLs, else None."""
    try:
        parsed = urlparse(url or "")
    except ValueError:
        return None
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        return None
    return parsed.hostname.lower()


def discover_profiles(chrome_dir=MAC_CHROME_DIR):
    """[(profile_name, History path)] for every profile that has one."""
    if not chrome_dir.is_dir():
        return []
    out = []
    for child in sorted(chrome_dir.iterdir()):
        history = child / "History"
        if child.is_dir() and history.is_file():
            out.append((child.name, history))
    return out


def copy_history(history_path, tmpdir):
    """Copy History (+wal/shm) so Chrome can stay open while reading.

    A live History file is locked by Chrome; reading the copy avoids
    both the lock and any risk to the original. The -wal copy keeps
    not-yet-checkpointed visits.
    """
    dest = Path(tmpdir) / "History"
    shutil.copy2(history_path, dest)
    for suffix in ("-wal", "-shm"):
        side = Path(str(history_path) + suffix)
        if side.is_file():
            shutil.copy2(side, Path(str(dest) + suffix))
    return dest


def read_visits(history_path):
    """All visits as dicts, oldest first. Read-only on a copy."""
    with tempfile.TemporaryDirectory() as tmpdir:
        copied = copy_history(history_path, tmpdir)
        conn = sqlite3.connect(f"file:{copied}?mode=ro", uri=True)
        try:
            rows = conn.execute(
                "SELECT v.id, v.visit_time, v.visit_duration, "
                "       u.url, u.title "
                "FROM visits v JOIN urls u ON u.id = v.url "
                "ORDER BY v.visit_time ASC, v.id ASC").fetchall()
        finally:
            conn.close()
    return [{"visit_id": r[0], "start_ms": chrome_time_to_ms(r[1]),
             "duration_ms": (r[2] or 0) // 1000,
             "url": r[3] or "", "title": r[4] or ""} for r in rows]


def visits_to_records(visits, *, device, profile, since_ms, until_ms,
                      cap_ms, min_ms, last_visit_ms, exclude):
    """Convert one profile's visits to ingest records + skip counts.

    Dwell for a visit without a recorded duration is estimated from
    the next visit in the same profile (any scheme: leaving to a
    chrome:// page still ends the dwell), capped at cap_ms.
    """
    records = []
    stats = {"visits": 0, "non_http": 0, "too_short": 0,
             "excluded": 0, "outside_range": 0}
    patterns = [p.lower() for p in exclude if p]
    for i, visit in enumerate(visits):
        start_ms = visit["start_ms"]
        if start_ms < since_ms or start_ms >= until_ms:
            stats["outside_range"] += 1
            continue
        stats["visits"] += 1
        domain = domain_of(visit["url"])
        if domain is None:
            stats["non_http"] += 1
            continue
        if visit["duration_ms"] > 0:
            dwell_ms = min(visit["duration_ms"], cap_ms)
            estimated = False
        elif i + 1 < len(visits):
            dwell_ms = min(visits[i + 1]["start_ms"] - start_ms, cap_ms)
            estimated = True
        else:
            dwell_ms = min(last_visit_ms, cap_ms)
            estimated = True
        if dwell_ms < min_ms:
            stats["too_short"] += 1
            continue
        title = visit["title"].strip()[:MAX_TITLE_CHARS]
        excluded = any(p in title.lower() or p in domain
                       for p in patterns)
        if excluded:
            stats["excluded"] += 1
        records.append({
            "device": device,
            "source": SOURCE,
            "kind": "tab",
            "start": datetime.fromtimestamp(
                start_ms / 1000, timezone.utc).isoformat(),
            "end": datetime.fromtimestamp(
                (start_ms + dwell_ms) / 1000, timezone.utc).isoformat(),
            "start_ms": start_ms,
            "end_ms": start_ms + dwell_ms,
            "app": APP_EXCLUDED if excluded else APP_BROWSER,
            "title": "" if excluded else title,
            "domain": None if excluded else domain,
            "project": None,
            "input_active": None,
            "passive": False,
            "schema_version": 1,
            "idempotency_key": ":".join(
                [device, SOURCE, profile, str(visit["visit_id"]),
                 str(start_ms)]),
            "meta": {"history_import": True,
                     "dwell_estimated": estimated,
                     "profile": profile},
        })
    return records, stats


def drop_overlapping(records, intervals):
    """Drop records overlapping any (start_ms, end_ms) interval.

    intervals must be sorted by start. Returns (kept, dropped_count).
    """
    if not intervals:
        return records, 0
    kept = []
    dropped = 0
    j = 0
    for record in sorted(records, key=lambda r: r["start_ms"]):
        while j < len(intervals) and intervals[j][1] <= record["start_ms"]:
            j += 1
        overlap = (j < len(intervals)
                   and intervals[j][0] < record["end_ms"])
        if overlap:
            dropped += 1
        else:
            kept.append(record)
    return kept, dropped


def fetch_browser_ext_intervals(endpoint, read_token, device,
                                since_ms, until_ms):
    """Existing browser-ext intervals from GET /records, week by week
    (the endpoint caps one query at 5000 records)."""
    intervals = []
    cursor = since_ms
    while cursor < until_ms:
        chunk_end = min(cursor + 7 * 24 * 3600 * 1000, until_ms)
        query = urllib.parse.urlencode({
            "device": device,
            "from": datetime.fromtimestamp(
                cursor / 1000, timezone.utc).isoformat(),
            "to": datetime.fromtimestamp(
                chunk_end / 1000, timezone.utc).isoformat(),
            "limit": 5000,
        })
        # curl, not urllib: the Worker's content-length can mismatch
        # under urllib (see scripts/claude_log_quality.py).
        payload = subprocess.run(
            ["curl", "-s", "-A", "activity-chrome-history-import/1.0",
             "-H", f"Authorization: Bearer {read_token}",
             f"{endpoint}/records?{query}"],
            capture_output=True, check=True).stdout
        for record in json.loads(payload).get("records", []):
            if record.get("source") == "browser-ext":
                intervals.append((record["start_ms"], record["end_ms"]))
        cursor = chunk_end
    return sorted(intervals)


def send_records(endpoint, device_token, device, records):
    """POST records to /ingest in batches; returns summed counters."""
    totals = {"received": 0, "inserted": 0, "duplicates": 0,
              "excluded": 0, "rejected": 0}
    for i in range(0, len(records), BATCH_SIZE):
        batch = [{k: v for k, v in r.items()
                  if k not in ("start_ms", "end_ms")}
                 for r in records[i:i + BATCH_SIZE]]
        body = json.dumps({
            "device": device,
            "sent_at": datetime.now(timezone.utc).isoformat(),
            "records": batch,
        })
        payload = subprocess.run(
            ["curl", "-s", "-A", "activity-chrome-history-import/1.0",
             "-H", f"Authorization: Bearer {device_token}",
             "-H", "Content-Type: application/json",
             "-d", body, f"{endpoint}/ingest"],
            capture_output=True, check=True).stdout
        result = json.loads(payload)
        if "error" in result:
            raise RuntimeError(f"ingest failed: {result['error']}")
        for key in totals:
            totals[key] += result.get(key, 0)
    return totals


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--device", default="mac-home")
    parser.add_argument("--days", type=int, default=90,
                        help="import this many days back (default 90)")
    parser.add_argument("--since", help="ISO start (overrides --days)")
    parser.add_argument("--until", help="ISO end (default: now)")
    parser.add_argument("--profile", action="append", default=[],
                        help="profile dir name, repeatable "
                             "(default: all profiles)")
    parser.add_argument("--history", action="append", default=[],
                        help="explicit History file path, repeatable")
    parser.add_argument("--exclude", action="append", default=[],
                        help="extra exclusion substring, repeatable")
    parser.add_argument("--cap-minutes", type=float, default=30)
    parser.add_argument("--min-seconds", type=float, default=10)
    parser.add_argument("--last-visit-seconds", type=float, default=60)
    parser.add_argument("--skip-after",
                        help="ISO cutoff: skip visits at/after this "
                             "(e.g. when the extension was configured)")
    parser.add_argument("--no-overlap-check", action="store_true",
                        help="do not fetch browser-ext intervals even "
                             "when ACTIVITY_READ_TOKEN is set")
    parser.add_argument("--send", action="store_true",
                        help="actually POST to /ingest "
                             "(default: dry run, counts only)")
    args = parser.parse_args(argv)

    endpoint = os.environ.get("ACTIVITY_ENDPOINT", "").rstrip("/")
    device_token = os.environ.get("ACTIVITY_DEVICE_TOKEN", "")
    read_token = os.environ.get("ACTIVITY_READ_TOKEN", "")
    if args.send and (not endpoint or not device_token):
        parser.error("--send needs ACTIVITY_ENDPOINT and "
                     "ACTIVITY_DEVICE_TOKEN in the environment")

    now_ms = int(datetime.now(timezone.utc).timestamp() * 1000)
    until_ms = parse_iso_ms(args.until) or now_ms
    since_ms = parse_iso_ms(args.since) or (
        until_ms - args.days * 24 * 3600 * 1000)
    skip_after_ms = parse_iso_ms(args.skip_after)
    if skip_after_ms is not None:
        until_ms = min(until_ms, skip_after_ms)

    if args.history:
        profiles = [(Path(p).parent.name or "custom", Path(p))
                    for p in args.history]
    else:
        profiles = discover_profiles()
        if args.profile:
            profiles = [p for p in profiles if p[0] in args.profile]
    if not profiles:
        print("No Chrome History file found. On macOS profiles live "
              f"under {MAC_CHROME_DIR}; use --history PATH otherwise.",
              file=sys.stderr)
        return 1

    records = []
    for name, path in profiles:
        profile_records, stats = visits_to_records(
            read_visits(path), device=args.device, profile=name,
            since_ms=since_ms, until_ms=until_ms,
            cap_ms=int(args.cap_minutes * 60_000),
            min_ms=int(args.min_seconds * 1000),
            last_visit_ms=int(args.last_visit_seconds * 1000),
            exclude=DEFAULT_EXCLUDE + args.exclude)
        records.extend(profile_records)
        print(f"{name}: {len(profile_records)} records "
              f"(visits in range {stats['visits']}, "
              f"non-http {stats['non_http']}, "
              f"too short {stats['too_short']}, "
              f"excluded {stats['excluded']})")
    records.sort(key=lambda r: r["start_ms"])

    if read_token and endpoint and not args.no_overlap_check:
        intervals = fetch_browser_ext_intervals(
            endpoint, read_token, args.device, since_ms, until_ms)
        records, dropped = drop_overlapping(records, intervals)
        print(f"browser-ext overlap check: {len(intervals)} existing "
              f"intervals, dropped {dropped} history visits")
    elif not args.no_overlap_check:
        print("No ACTIVITY_READ_TOKEN/ACTIVITY_ENDPOINT: skipping the "
              "browser-ext overlap check. Use --skip-after <extension "
              "setup time> if the range reaches into extension days.")

    if records:
        first = datetime.fromtimestamp(
            records[0]["start_ms"] / 1000).astimezone()
        last = datetime.fromtimestamp(
            records[-1]["start_ms"] / 1000).astimezone()
        print(f"total: {len(records)} records, "
              f"{first:%Y-%m-%d %H:%M} .. {last:%Y-%m-%d %H:%M} local")
    else:
        print("total: 0 records")

    if not args.send:
        print("dry run: nothing sent (add --send to import)")
        return 0
    totals = send_records(endpoint, device_token, args.device, records)
    print(f"sent: {totals}")
    print("Rebuild each imported day: POST /run?date=YYYY-MM-DD "
          "(read token) so calendars pick the records up.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
