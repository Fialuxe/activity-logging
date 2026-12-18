# Copyright 2026 Fialuxe
# SPDX-License-Identifier: Apache-2.0

"""Block-formation prototype for the activity-logging base.

Pure deterministic code: activity records in, calendar blocks and
coverage out. No network and no calendar writes. This is the
throwaway prototype the Worker's block formation (worker/blocks.js)
was designed from; it is kept for reference, not used in production.

Records are dicts with "start" and "end" (epoch seconds) and "app";
"passive" and "input_active" may be present and are ignored here.
"""

from __future__ import annotations

import dataclasses
from typing import Any

Record = dict[str, Any]
Detour = tuple[str, float]


@dataclasses.dataclass
class Block:
    """A calendar block: one app's time span plus folded-in detours.

    Attributes:
        start: Block start, epoch seconds.
        end: Block end, epoch seconds.
        app: App the block is attributed to.
        detours: Short visits to other apps inside the block, as
            (app, seconds) pairs.
    """

    start: float
    end: float
    app: str
    detours: list[Detour] = dataclasses.field(default_factory=list)

    @property
    def dur(self) -> float:
        """Block duration in seconds."""
        return self.end - self.start


def make_blocks(
    records: list[Record],
    merge_gap: float = 600,
    detour_max: float = 120,
    noise_max: float = 5,
) -> list[Block]:
    """Turns activity records into calendar blocks.

    Three passes: (1) coalesce adjacent same-app records across short
    gaps; (2) fold a short B between two A's (A-B-A) into A as a
    detour; (3) fold remaining short blocks into the previous block as
    detours.

    Args:
        records: Activity records; not modified.
        merge_gap: Largest gap in seconds that still joins two records
            or blocks.
        detour_max: Records shorter than this many seconds can become
            detours.
        noise_max: Records this short or shorter are dropped as noise.

    Returns:
        Blocks in start order.
    """
    recs = sorted(
        (r for r in records if r["end"] - r["start"] > noise_max),
        key=lambda r: r["start"],
    )

    # 1) Coalesce adjacent same-app records across short gaps.
    merged: list[Record] = []
    for r in recs:
        if (merged and merged[-1]["app"] == r["app"]
                and r["start"] - merged[-1]["end"] <= merge_gap):
            merged[-1]["end"] = max(merged[-1]["end"], r["end"])
        else:
            merged.append(dict(r))

    # 2) A-B-A: a short B between the same A within merge_gap folds
    # into A as a detour.
    out: list[Block] = []
    i = 0
    while i < len(merged):
        cur = merged[i]
        if i + 2 < len(merged):
            detour, after = merged[i + 1], merged[i + 2]
            if (after["app"] == cur["app"]
                    and detour["end"] - detour["start"] < detour_max
                    and after["start"] - cur["end"] <= merge_gap):
                detour_secs = detour["end"] - detour["start"]
                out.append(Block(cur["start"], after["end"], cur["app"],
                                 [(detour["app"], detour_secs)]))
                i += 3
                continue
        out.append(Block(cur["start"], cur["end"], cur["app"]))
        i += 1

    # 3) Remaining short blocks fold into the previous block as
    # detours (a short block is kept when it comes first).
    final: list[Block] = []
    for b in out:
        if (b.dur < detour_max and final
                and b.start - final[-1].end <= merge_gap):
            final[-1].detours.append((b.app, b.dur))
            final[-1].end = max(final[-1].end, b.end)
        elif (final and final[-1].app == b.app
              and b.start - final[-1].end <= merge_gap):
            final[-1].end = max(final[-1].end, b.end)
            final[-1].detours += b.detours
        else:
            final.append(b)
    return final


def coverage(
    blocks: list[Block], day_start: float, day_end: float
) -> tuple[float, list[tuple[float, float]]]:
    """Computes how much of a window the blocks cover.

    This is the "everything recorded" metric: the union of block time
    over the window, plus the unrecorded gaps.

    Args:
        blocks: Blocks from make_blocks().
        day_start: Window start, epoch seconds.
        day_end: Window end, epoch seconds.

    Returns:
        (fraction, gaps): the covered fraction of the window in
        [0, 1], and the unrecorded (start, end) gaps, largest first.
    """
    intervals = sorted(
        (max(b.start, day_start), min(b.end, day_end))
        for b in blocks
        if b.end > day_start and b.start < day_end)
    union = 0.0
    gaps: list[tuple[float, float]] = []
    cur_end = day_start
    for s, e in intervals:
        if s > cur_end:
            gaps.append((cur_end, s))
        if e > cur_end:
            union += e - max(s, cur_end)
            cur_end = e
    if cur_end < day_end:
        gaps.append((cur_end, day_end))
    gaps.sort(key=lambda g: g[1] - g[0], reverse=True)
    return union / (day_end - day_start), gaps
