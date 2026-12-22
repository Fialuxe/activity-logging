#!/usr/bin/env python3
"""Claude Code log quality report (POOGI loop, DESIGN.md).

Measures titled %, trivial titles, prompt points vs intervals,
exact duplicates, and hook/harvest overlap from server records.
Usage: ACTIVITY_READ_TOKEN=... python3 claude_log_quality.py [device]
"""
import collections
import json
import os
import re
import sys
import urllib.request

ENDPOINT = os.environ.get(
    "ACTIVITY_ENDPOINT", "https://activity.example.workers.dev")
TRIVIAL = re.compile(
    r"^(/|!|ok$|continue\.?$|はい|ありがとう|"
    r"\[(subagent|request interrupted|system|task notification|"
    r"image)|your (claude\.ai )?(usage )?limit (has reset|"
    r"will reset|resets)\b)", re.I)


def main() -> int:
    device = sys.argv[1] if len(sys.argv) > 1 else "mac-home"
    token = os.environ.get("ACTIVITY_READ_TOKEN", "")
    url = (f"{ENDPOINT}/records?device={device}"
           "&from=2026-10-01T00:00:00%2B09:00"
           "&to=2027-01-01T00:00:00%2B09:00&limit=5000")
    # curl: the Worker's content-length can mismatch under urllib.
    import subprocess
    payload = subprocess.run(
        ["curl", "-s", "-A", "activity-log-quality/1.0",
         "-H", f"Authorization: Bearer {token}", url],
        capture_output=True, check=True).stdout
    records = json.loads(payload)["records"]
    claude = [r for r in records
              if r["source"] in ("claude-hook", "log-harvest")]
    for source in ("claude-hook", "log-harvest"):
        rows = [r for r in claude if r["source"] == source]
        titled = [r for r in rows if r.get("title")]
        trivial = [r for r in titled
                   if TRIVIAL.match(r["title"].strip())
                   or len(r["title"].strip()) < 4]
        points = [r for r in rows if r["start_ms"] == r["end_ms"]]
        intervals = [r for r in rows if r["end_ms"] > r["start_ms"]]
        print(f"{source}: n={len(rows)} titled={len(titled)} "
              f"({len(titled) / max(len(rows), 1):.0%}) "
              f"trivial={len(trivial)} points={len(points)} "
              f"intervals={len(intervals)} "
              f"interval_titled={sum(1 for r in intervals if r.get('title'))}")
        for r in trivial[:10]:
            print(f"  trivial: {r['title']}")
        ctx = [(r.get("meta") or {}).get("context") or {} for r in intervals]
        def pct(key):
            n = sum(1 for c in ctx if c.get(key))
            return f"{key}={n}({n / max(len(ctx), 1):.0%})"
        print("  context: " + " ".join(
            pct(k) for k in ("cwd", "prompts", "files")))
    keys = collections.Counter(
        (r["source"], r["start_ms"], r["end_ms"]) for r in claude)
    print(f"exact duplicate keys: {sum(1 for v in keys.values() if v > 1)}")
    hook = [r for r in claude if r["source"] == "claude-hook"
            and r["end_ms"] > r["start_ms"]]
    harvest = [r for r in claude if r["source"] == "log-harvest"
               and r["end_ms"] > r["start_ms"]]
    overlap = sum(1 for a in hook for b in harvest
                  if a["start_ms"] < b["end_ms"]
                  and b["start_ms"] < a["end_ms"])
    print(f"hook intervals overlapping harvest: {overlap}/{len(hook)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
