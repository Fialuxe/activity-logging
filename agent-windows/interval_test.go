// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

package main

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

var jst = time.FixedZone("JST", 9*60*60)

func at(hour, minute, sec int) time.Time {
	return time.Date(2026, 12, 18, hour, minute, sec, 0, jst)
}

func testBuilder() *Builder {
	return &Builder{
		Device:          "win-home",
		Exclude:         []string{"1Password", "secret-title"},
		AFKThreshold:    5 * time.Minute,
		ActiveThreshold: 60 * time.Second,
		MaxGap:          2 * time.Hour, // tests use sparse samples; the gap test narrows this
		SplitAfter:      0,             // individual tests opt in
	}
}

func fg(t time.Time, app, title string, idle time.Duration) Sample {
	return Sample{At: t, App: app, Title: title, Idle: idle}
}

func TestIntervalOnAppAndTitleChange(t *testing.T) {
	b := testBuilder()
	if recs := b.Observe(fg(at(9, 0, 0), "Unity.exe", "ExampleProject - Unity 6", 0)); len(recs) != 0 {
		t.Fatalf("first sample emitted %v", recs)
	}
	if recs := b.Observe(fg(at(9, 0, 3), "Unity.exe", "ExampleProject - Unity 6", 3*time.Second)); len(recs) != 0 {
		t.Fatalf("unchanged sample emitted %v", recs)
	}
	recs := b.Observe(fg(at(9, 12, 0), "chrome.exe", "Amazon", 0))
	if len(recs) != 1 {
		t.Fatalf("app change emitted %d records, want 1", len(recs))
	}
	r := recs[0]
	if r.Device != "win-home" || r.Source != "pc-agent" || r.Kind != "foreground" ||
		r.App != "Unity.exe" || r.Title != "ExampleProject - Unity 6" ||
		!r.Start.Equal(at(9, 0, 0)) || !r.End.Equal(at(9, 12, 0)) ||
		!r.InputActive || r.Passive || r.SchemaVersion != 1 {
		t.Errorf("unexpected record: %+v", r)
	}
	if want := "win-home:2026-12-18T09:00:00+09:00:Unity.exe"; r.IdempotencyKey != want {
		t.Errorf("idempotency key = %q, want %q", r.IdempotencyKey, want)
	}
	// Title change within the same app is also a new interval.
	recs = b.Observe(fg(at(9, 15, 0), "chrome.exe", "YouTube", 0))
	if len(recs) != 1 || recs[0].Title != "Amazon" || !recs[0].End.Equal(at(9, 15, 0)) {
		t.Errorf("title change records = %+v", recs)
	}
	recs = b.Close(at(9, 20, 0))
	if len(recs) != 1 || recs[0].Title != "YouTube" || !recs[0].End.Equal(at(9, 20, 0)) {
		t.Errorf("close records = %+v", recs)
	}
}

func TestRecordJSONShape(t *testing.T) {
	b := testBuilder()
	b.Observe(fg(at(9, 0, 0), "Unity.exe", "ExampleProject", 0))
	recs := b.Close(at(9, 1, 0))
	data, err := json.Marshal(recs[0])
	if err != nil {
		t.Fatal(err)
	}
	want := `{"device":"win-home","source":"pc-agent","kind":"foreground","start":"2026-12-18T09:00:00+09:00","end":"2026-12-18T09:01:00+09:00","app":"Unity.exe","title":"ExampleProject","input_active":true,"passive":false,"schema_version":1,"idempotency_key":"win-home:2026-12-18T09:00:00+09:00:Unity.exe"}`
	if string(data) != want {
		t.Errorf("JSON =\n%s\nwant\n%s", data, want)
	}
}

func TestAFKRetroactiveTrimAndResume(t *testing.T) {
	b := testBuilder()
	b.Observe(fg(at(10, 0, 0), "Code.exe", "main.go", 0))
	b.Observe(fg(at(10, 4, 0), "Code.exe", "main.go", 4*time.Minute))
	// Idle crosses 5m at 10:05:03 with last input at 10:00:03.
	recs := b.Observe(fg(at(10, 5, 3), "Code.exe", "main.go", 5*time.Minute))
	if len(recs) != 1 || recs[0].Kind != "foreground" || !recs[0].End.Equal(at(10, 0, 3)) {
		t.Fatalf("foreground trim = %+v, want end 10:00:03", recs)
	}
	// App changes while afk do not split the afk interval.
	if recs := b.Observe(fg(at(10, 20, 0), "chrome.exe", "news", 20*time.Minute)); len(recs) != 0 {
		t.Fatalf("afk sample emitted %v", recs)
	}
	// Input resumes: idle drops to 2s at 10:30:02, so afk ends 10:30:00.
	recs = b.Observe(fg(at(10, 30, 2), "chrome.exe", "news", 2*time.Second))
	if len(recs) != 1 || recs[0].Kind != "afk" || recs[0].App != "" || recs[0].Title != "" ||
		!recs[0].Start.Equal(at(10, 0, 3)) || !recs[0].End.Equal(at(10, 30, 0)) ||
		recs[0].InputActive || recs[0].Meta["reason"] != "idle" {
		t.Errorf("afk record = %+v", recs)
	}
	if want := "win-home:2026-12-18T10:00:03+09:00:afk"; recs[0].IdempotencyKey != want {
		t.Errorf("afk key = %q, want %q", recs[0].IdempotencyKey, want)
	}
}

func TestLockIsAFKImmediately(t *testing.T) {
	b := testBuilder()
	b.Observe(fg(at(11, 0, 0), "Unity.exe", "ExampleProject", 0))
	locked := fg(at(11, 10, 0), "LockApp.exe", "", 3*time.Second)
	locked.Locked = true
	recs := b.Observe(locked)
	if len(recs) != 1 || recs[0].Kind != "foreground" || !recs[0].End.Equal(at(11, 10, 0)) {
		t.Fatalf("lock transition = %+v", recs)
	}
	// Unlock with recent input ends the afk interval.
	recs = b.Observe(fg(at(11, 25, 0), "Unity.exe", "ExampleProject", 1*time.Second))
	if len(recs) != 1 || recs[0].Kind != "afk" || recs[0].Meta["reason"] != "lock" ||
		!recs[0].Start.Equal(at(11, 10, 0)) {
		t.Errorf("unlock afk record = %+v", recs)
	}
	// Unlock boundary must not predate the last locked sample even if
	// idle looks large-but-under-threshold.
	b2 := testBuilder()
	b2.Observe(fg(at(11, 0, 0), "Unity.exe", "ExampleProject", 0))
	l := fg(at(11, 10, 0), "", "", 0)
	l.Locked = true
	b2.Observe(l)
	l2 := fg(at(11, 20, 0), "", "", 0)
	l2.Locked = true
	b2.Observe(l2)
	recs = b2.Observe(fg(at(11, 20, 3), "Unity.exe", "ExampleProject", 4*time.Minute))
	if len(recs) != 1 || !recs[0].End.Equal(at(11, 20, 0)) {
		t.Errorf("unlock clamp = %+v, want afk end 11:20:00", recs)
	}
}

func TestExcludedKeepsTimingDropsContent(t *testing.T) {
	b := testBuilder()
	b.Observe(fg(at(12, 0, 0), "chrome.exe", "docs", 0))
	// Match on app (case-insensitive).
	recs := b.Observe(fg(at(12, 5, 0), "1password.exe", "Vault", 0))
	if len(recs) != 1 || recs[0].App != "chrome.exe" {
		t.Fatalf("pre-exclusion record = %+v", recs)
	}
	// Match on title in a different app: still the same excluded
	// interval, no split, nothing about either app survives.
	if recs := b.Observe(fg(at(12, 8, 0), "chrome.exe", "my SECRET-TITLE page", 0)); len(recs) != 0 {
		t.Fatalf("excluded-to-excluded emitted %v", recs)
	}
	recs = b.Observe(fg(at(12, 10, 0), "chrome.exe", "docs", 0))
	if len(recs) != 1 || recs[0].Kind != "foreground" || recs[0].App != "excluded" ||
		recs[0].Title != "" || !recs[0].Start.Equal(at(12, 5, 0)) || !recs[0].End.Equal(at(12, 10, 0)) {
		t.Errorf("excluded record = %+v", recs)
	}
}

func TestSplitAfterBoundsLoss(t *testing.T) {
	b := testBuilder()
	b.SplitAfter = 5 * time.Minute
	b.Observe(fg(at(13, 0, 0), "Unity.exe", "ExampleProject", 0))
	if recs := b.Observe(fg(at(13, 4, 57), "Unity.exe", "ExampleProject", 0)); len(recs) != 0 {
		t.Fatalf("before split emitted %v", recs)
	}
	recs := b.Observe(fg(at(13, 5, 0), "Unity.exe", "ExampleProject", 0))
	if len(recs) != 1 || !recs[0].Start.Equal(at(13, 0, 0)) || !recs[0].End.Equal(at(13, 5, 0)) {
		t.Fatalf("split record = %+v", recs)
	}
	recs = b.Close(at(13, 7, 0))
	if len(recs) != 1 || !recs[0].Start.Equal(at(13, 5, 0)) || !recs[0].End.Equal(at(13, 7, 0)) {
		t.Errorf("post-split close = %+v", recs)
	}
	if recs[0].IdempotencyKey == "win-home:2026-12-18T13:00:00+09:00:Unity.exe" {
		t.Errorf("split chunks must have distinct idempotency keys")
	}
}

func TestGapLeavesUnknownBlank(t *testing.T) {
	b := testBuilder()
	b.MaxGap = 90 * time.Second
	b.Observe(fg(at(14, 0, 0), "Unity.exe", "ExampleProject", 0))
	b.Observe(fg(at(14, 0, 3), "Unity.exe", "ExampleProject", 0))
	// PC slept 14:00:03 -> 15:00:00. The interval closes at the last
	// observed sample; the sleep is not claimed as anything.
	recs := b.Observe(fg(at(15, 0, 0), "Unity.exe", "ExampleProject", 0))
	if len(recs) != 1 || !recs[0].End.Equal(at(14, 0, 3)) {
		t.Fatalf("gap close = %+v", recs)
	}
	recs = b.Close(at(15, 1, 0))
	if len(recs) != 1 || !recs[0].Start.Equal(at(15, 0, 0)) {
		t.Errorf("after gap = %+v", recs)
	}
}

func TestFirstSampleAFKNotBackdated(t *testing.T) {
	b := testBuilder()
	// Agent starts while the user has already been away 30 minutes:
	// afk starts at the first sample, not 30 minutes before the agent
	// existed.
	b.Observe(fg(at(16, 0, 0), "chrome.exe", "news", 30*time.Minute))
	recs := b.Observe(fg(at(16, 10, 0), "chrome.exe", "news", 0))
	if len(recs) != 1 || recs[0].Kind != "afk" || !recs[0].Start.Equal(at(16, 0, 0)) {
		t.Errorf("first-sample afk = %+v", recs)
	}
}

func TestInputActiveAnySampleAndNoneApp(t *testing.T) {
	b := testBuilder()
	// Reading without touching anything: idle grows past 60s but the
	// interval started active, so input_active stays true. The afk
	// threshold, not this flag, ends the interval.
	b.Observe(fg(at(17, 0, 0), "chrome.exe", "article", 0))
	b.Observe(fg(at(17, 3, 0), "chrome.exe", "article", 3*time.Minute))
	recs := b.Observe(fg(at(17, 4, 0), "", "", 0))
	if len(recs) != 1 || !recs[0].InputActive {
		t.Errorf("reading interval = %+v", recs)
	}
	recs = b.Close(at(17, 5, 0))
	if len(recs) != 1 || recs[0].App != "(none)" {
		t.Errorf("no-foreground interval = %+v", recs)
	}
	// An interval where every sample was already idle >=60s (but under
	// the afk threshold) reports input_active false.
	b2 := testBuilder()
	b2.Observe(fg(at(18, 0, 0), "chrome.exe", "video", 2*time.Minute))
	recs = b2.Close(at(18, 2, 0))
	if len(recs) != 1 || recs[0].InputActive {
		t.Errorf("idle-but-not-afk interval = %+v", recs)
	}
}

func TestClockBackwardsIgnoredAndZeroLengthDropped(t *testing.T) {
	b := testBuilder()
	b.Observe(fg(at(19, 0, 0), "Unity.exe", "ExampleProject", 0))
	if recs := b.Observe(fg(at(18, 59, 0), "chrome.exe", "x", 0)); len(recs) != 0 {
		t.Fatalf("backwards sample emitted %v", recs)
	}
	recs := b.Close(at(19, 1, 0))
	if len(recs) != 1 || recs[0].App != "Unity.exe" {
		t.Errorf("after backwards sample = %+v", recs)
	}
	b2 := testBuilder()
	b2.Observe(fg(at(19, 0, 0), "Unity.exe", "ExampleProject", 0))
	if recs := b2.Close(at(19, 0, 0)); len(recs) != 0 {
		t.Errorf("zero-length close emitted %v", recs)
	}
}

func TestTitleTruncated(t *testing.T) {
	b := testBuilder()
	long := strings.Repeat("あ", 600)
	b.Observe(fg(at(20, 0, 0), "chrome.exe", long, 0))
	recs := b.Close(at(20, 1, 0))
	if got := len([]rune(recs[0].Title)); got != maxTitleRunes {
		t.Errorf("title runes = %d, want %d", got, maxTitleRunes)
	}
}
