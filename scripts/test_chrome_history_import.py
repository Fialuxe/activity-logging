#!/usr/bin/env python3
# Copyright 2026 Fialuxe
# SPDX-License-Identifier: Apache-2.0
"""Tests for chrome_history_import.py (stdlib unittest, no network).

Run: python3 -m unittest scripts.test_chrome_history_import
 or: python3 scripts/test_chrome_history_import.py
"""

import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import chrome_history_import as imp

T0 = 1_765_000_000_000  # arbitrary epoch ms


def visit(vid, start_ms, duration_ms=0, url="https://example.com/",
          title="Example"):
    return {"visit_id": vid, "start_ms": start_ms,
            "duration_ms": duration_ms, "url": url, "title": title}


def convert(visits, **overrides):
    kwargs = dict(device="mac-home", profile="Default",
                  since_ms=T0 - 1000, until_ms=T0 + 10 * 3600_000,
                  cap_ms=30 * 60_000, min_ms=10_000,
                  last_visit_ms=60_000, exclude=["1password"])
    kwargs.update(overrides)
    return imp.visits_to_records(visits, **kwargs)


class ChromeTimeTest(unittest.TestCase):
    def test_epoch_conversion(self):
        # 2026-01-01T00:00:00Z in Chrome microseconds.
        unix_ms = 1767225600000
        chrome_us = (unix_ms // 1000 + 11644473600) * 1_000_000
        self.assertEqual(imp.chrome_time_to_ms(chrome_us), unix_ms)


class VisitsToRecordsTest(unittest.TestCase):
    def test_recorded_duration_wins_and_is_capped(self):
        records, _ = convert([
            visit(1, T0, duration_ms=2 * 3600_000),
            visit(2, T0 + 5 * 60_000, duration_ms=60_000),
        ])
        self.assertEqual(records[0]["end_ms"] - T0, 30 * 60_000)
        self.assertFalse(records[0]["meta"]["dwell_estimated"])

    def test_dwell_estimated_from_next_visit(self):
        records, _ = convert([
            visit(1, T0),
            visit(2, T0 + 3 * 60_000, duration_ms=60_000),
        ])
        self.assertEqual(records[0]["end_ms"] - T0, 3 * 60_000)
        self.assertTrue(records[0]["meta"]["dwell_estimated"])

    def test_last_visit_uses_default_dwell(self):
        records, _ = convert([visit(1, T0)])
        self.assertEqual(records[0]["end_ms"] - T0, 60_000)

    def test_short_and_non_http_skipped(self):
        records, stats = convert([
            visit(1, T0),
            visit(2, T0 + 5_000, url="chrome://settings/", title=""),
            visit(3, T0 + 60_000, duration_ms=60_000),
        ])
        # Visit 1 dwell is 5s (next visit), under the 10s floor.
        self.assertEqual([r["title"] for r in records], ["Example"])
        self.assertEqual(stats["too_short"], 1)
        self.assertEqual(stats["non_http"], 1)

    def test_excluded_collapses_to_timing_only(self):
        records, stats = convert([
            visit(1, T0, duration_ms=60_000,
                  url="https://my.1password.com/vault",
                  title="1Password Vault"),
        ])
        self.assertEqual(records[0]["app"], "excluded")
        self.assertEqual(records[0]["title"], "")
        self.assertIsNone(records[0]["domain"])
        self.assertEqual(stats["excluded"], 1)

    def test_domain_only_no_full_url(self):
        records, _ = convert([
            visit(1, T0, duration_ms=60_000,
                  url="https://Example.COM/path?q=secret"),
        ])
        self.assertEqual(records[0]["domain"], "example.com")
        self.assertNotIn("url", records[0]["meta"])
        self.assertEqual(records[0]["source"], "chrome-history")
        self.assertEqual(records[0]["kind"], "tab")

    def test_idempotency_key_deterministic(self):
        visits = [visit(7, T0, duration_ms=60_000)]
        first, _ = convert(visits)
        second, _ = convert(visits)
        self.assertEqual(first[0]["idempotency_key"],
                         second[0]["idempotency_key"])
        self.assertEqual(
            first[0]["idempotency_key"],
            f"mac-home:chrome-history:Default:7:{T0}")

    def test_outside_range_skipped(self):
        records, stats = convert(
            [visit(1, T0 - 5000, duration_ms=60_000)],
            since_ms=T0)
        self.assertEqual(records, [])
        self.assertEqual(stats["outside_range"], 1)


class OverlapTest(unittest.TestCase):
    def test_drop_overlapping_browser_ext(self):
        records, _ = convert([
            visit(1, T0, duration_ms=60_000),
            visit(2, T0 + 10 * 60_000, duration_ms=60_000),
        ])
        kept, dropped = imp.drop_overlapping(
            records, [(T0 + 30_000, T0 + 90_000)])
        self.assertEqual(dropped, 1)
        self.assertEqual(len(kept), 1)
        self.assertEqual(kept[0]["start_ms"], T0 + 10 * 60_000)


class ReadVisitsTest(unittest.TestCase):
    def test_reads_copied_history_sqlite(self):
        with tempfile.TemporaryDirectory() as tmp:
            history = Path(tmp) / "History"
            conn = sqlite3.connect(history)
            conn.execute("CREATE TABLE urls (id INTEGER PRIMARY KEY, "
                         "url TEXT, title TEXT)")
            conn.execute("CREATE TABLE visits (id INTEGER PRIMARY KEY, "
                         "url INTEGER, visit_time INTEGER, "
                         "visit_duration INTEGER)")
            chrome_us = (T0 // 1000 + 11644473600) * 1_000_000
            conn.execute("INSERT INTO urls VALUES (1, ?, ?)",
                         ("https://example.com/", "Example"))
            conn.execute("INSERT INTO visits VALUES (1, 1, ?, ?)",
                         (chrome_us, 120_000_000))
            conn.commit()
            conn.close()
            visits = imp.read_visits(history)
        self.assertEqual(len(visits), 1)
        self.assertEqual(visits[0]["start_ms"], T0)
        self.assertEqual(visits[0]["duration_ms"], 120_000)
        self.assertEqual(visits[0]["title"], "Example")


if __name__ == "__main__":
    unittest.main()
