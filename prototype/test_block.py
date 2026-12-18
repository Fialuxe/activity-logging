# Copyright 2026 Fialuxe
# SPDX-License-Identifier: Apache-2.0

"""Tests for the block-formation prototype (block.py)."""

import unittest

from block import coverage, make_blocks


def rec(start: float, end: float, app: str) -> dict:
    """Builds a minimal activity record."""
    return {"start": start, "end": end, "app": app}


class SyntheticDayTest(unittest.TestCase):
    """A synthetic PC day: editor, a 1-minute detour, back to the
    editor, chat, a noise record, an unrecorded gap, then docs."""

    def setUp(self):
        self.day = [
            rec(0, 3600, "Editor"),
            rec(3600, 3660, "Shopping"),
            rec(3660, 7200, "Editor"),
            rec(7200, 7800, "Chat"),
            rec(7800, 7803, "Noise"),
            rec(9000, 9600, "Docs"),
        ]

    def test_short_visit_folds_into_detour(self):
        blocks = make_blocks(self.day)
        self.assertEqual([b.app for b in blocks], ["Editor", "Chat", "Docs"])
        self.assertEqual(blocks[0].detours, [("Shopping", 60)])

    def test_coverage_reports_largest_gap_first(self):
        fraction, gaps = coverage(make_blocks(self.day), 0, 10800)
        self.assertGreater(fraction, 0.7)
        self.assertLess(fraction, 0.85)
        self.assertEqual(gaps[0], (7800, 9000))


if __name__ == "__main__":
    unittest.main()
