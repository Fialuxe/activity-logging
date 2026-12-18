# Copyright 2026 Fialuxe
# SPDX-License-Identifier: Apache-2.0

from block import make_blocks, coverage
def rec(s,e,app): return {"start":s,"end":e,"app":app}
# synthetic PC day: Unity, 1min Amazon detour, back to Unity, long Slack, noise
day=[rec(0,3600,"Unity"),rec(3600,3660,"Amazon"),rec(3660,7200,"Unity"),
     rec(7200,7800,"Slack"),rec(7800,7803,"Noise"),rec(9000,9600,"Docs")]
b=make_blocks(day)
assert [x.app for x in b]==["Unity","Slack","Docs"], b
assert b[0].detours and b[0].detours[0][0]=="Amazon"
cov,gaps=coverage(b,0,10800)
assert 0.7<cov<0.85 and gaps[0]==(7800,9000), (cov,gaps)
print("synthetic OK:", [(x.app,round(x.dur/60),x.detours) for x in b], "coverage", round(cov,3))
