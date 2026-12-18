# Copyright 2026 Fialuxe
# SPDX-License-Identifier: Apache-2.0

"""Block-formation prototype for the activity-logging base (DESIGN.md section 7).
Pure deterministic code: records in, calendar blocks + coverage out.
No network, no calendar writes. Records: dicts with start/end epoch sec, app, optional passive/input_active.
"""
from dataclasses import dataclass, field

@dataclass
class Block:
    start: float; end: float; app: str
    detours: list = field(default_factory=list)  # (app, seconds)
    @property
    def dur(self): return self.end - self.start

def make_blocks(records, merge_gap=600, detour_max=120, noise_max=5):
    recs = sorted([r for r in records if r["end"] - r["start"] > noise_max],
                  key=lambda r: r["start"])
    # 1) coalesce adjacent same-app records across short gaps
    merged = []
    for r in recs:
        if merged and merged[-1]["app"] == r["app"] and r["start"] - merged[-1]["end"] <= merge_gap:
            merged[-1]["end"] = max(merged[-1]["end"], r["end"])
        else:
            merged.append(dict(r))
    # 2) A-B-A: short B between same A within merge_gap folds into A as a detour
    out, i = [], 0
    while i < len(merged):
        cur = merged[i]
        if (i + 2 < len(merged) and merged[i+2]["app"] == cur["app"]
                and merged[i+1]["end"] - merged[i+1]["start"] < detour_max
                and merged[i+2]["start"] - cur["end"] <= merge_gap):
            b = Block(cur["start"], merged[i+2]["end"], cur["app"],
                      [(merged[i+1]["app"], merged[i+1]["end"] - merged[i+1]["start"])])
            out.append(b); i += 3
        else:
            out.append(Block(cur["start"], cur["end"], cur["app"])); i += 1
    # 3) remaining short blocks fold into previous block as detours (kept if first)
    final = []
    for b in out:
        if b.dur < detour_max and final and b.start - final[-1].end <= merge_gap:
            final[-1].detours.append((b.app, b.dur))
            final[-1].end = max(final[-1].end, b.end)
        elif final and final[-1].app == b.app and b.start - final[-1].end <= merge_gap:
            final[-1].end = max(final[-1].end, b.end); final[-1].detours += b.detours
        else:
            final.append(b)
    return final

def coverage(blocks, day_start, day_end):
    """Union of block time / window, plus largest unrecorded gaps. The 'all recorded' metric."""
    iv = sorted((max(b.start, day_start), min(b.end, day_end)) for b in blocks if b.end > day_start and b.start < day_end)
    union, gaps, cur_end = 0.0, [], day_start
    for s, e in iv:
        if s > cur_end: gaps.append((cur_end, s))
        if e > cur_end: union += e - max(s, cur_end); cur_end = e
    if cur_end < day_end: gaps.append((cur_end, day_end))
    return union / (day_end - day_start), sorted(gaps, key=lambda g: g[1]-g[0], reverse=True)
