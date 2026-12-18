// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

package main

import (
	"strings"
	"time"
	"unicode/utf8"
)

// Record is one interval in the common ingest schema (DESIGN.md §3).
// Field names and values follow the schema exactly; the server merges
// these into blocks, so the agent only has to be honest about intervals.
type Record struct {
	Device         string            `json:"device"`
	Source         string            `json:"source"` // always "pc-agent"
	Kind           string            `json:"kind"`   // "foreground" | "afk"
	Start          time.Time         `json:"start"`
	End            time.Time         `json:"end"`
	App            string            `json:"app"`   // exe base name, "excluded", "(none)", or "" for afk
	Title          string            `json:"title"` // window title; "" when excluded or afk
	InputActive    bool              `json:"input_active"`
	Passive        bool              `json:"passive"` // always false in v1 (§14-7 passive detection is later work)
	SchemaVersion  int               `json:"schema_version"`
	IdempotencyKey string            `json:"idempotency_key"`
	Meta           map[string]string `json:"meta,omitempty"` // afk only: {"reason":"idle"|"lock"}
}

// Sample is one poll of the foreground state. It is produced by the
// platform layer (platform_windows.go) and consumed by Builder, which is
// pure logic and unit-tested on any OS.
type Sample struct {
	At     time.Time
	App    string        // exe base name, e.g. "Unity.exe"; "" if no foreground window
	Title  string        // window title
	Idle   time.Duration // time since last keyboard/mouse input
	Locked bool          // lock screen / secure desktop is showing
}

const (
	kindForeground = "foreground"
	kindAFK        = "afk"

	appExcluded = "excluded"
	appNone     = "(none)"

	// Titles longer than this are truncated. Real window titles are far
	// shorter; the cap only bounds queue line size.
	maxTitleRunes = 512
)

// Builder turns a stream of Samples into interval Records, emitting a
// record only when something changes (DESIGN.md §14-6: heartbeat samples
// must not become D1 rows). One deliberate addition: an interval longer
// than SplitAfter is cut into consecutive records with the same app/title.
// The server's heartbeat-merge step (§7 step 1) rejoins them, and the cut
// bounds data loss on crash/power-off/logoff to SplitAfter instead of
// losing a whole multi-hour session that never "changed". At 5 minutes
// this adds at most ~200 records/day, far inside the §6 budget.
// Set SplitAfter <= 0 to disable.
type Builder struct {
	Device          string
	Exclude         []string
	AFKThreshold    time.Duration // idle at/above this is afk; default 5m (§7)
	ActiveThreshold time.Duration // idle below this counts as input_active; default 60s
	MaxGap          time.Duration // sample gap above this (sleep, suspend) closes the interval at the last sample, leaving an honest unknown blank (§14-1); default 90s
	SplitAfter      time.Duration // see above; default 5m

	cur     *openInterval
	lastAt  time.Time
	started bool
}

type openInterval struct {
	kind        string
	app         string
	title       string
	reason      string // afk only: "idle" | "lock"
	start       time.Time
	inputActive bool // any sample in the interval had idle < ActiveThreshold
}

// NewBuilder returns a Builder configured from cfg. The thresholds that
// are not in the config file (input_active at 60s, unknown-blank gap at
// 90s) are fixed here; see the Builder field comments.
func NewBuilder(cfg Config) *Builder {
	b := &Builder{
		Device:          cfg.Device,
		Exclude:         cfg.Exclude,
		AFKThreshold:    time.Duration(cfg.AFKSeconds) * time.Second,
		ActiveThreshold: 60 * time.Second,
		MaxGap:          90 * time.Second,
		SplitAfter:      time.Duration(cfg.MaxIntervalSeconds) * time.Second,
	}
	if cfg.MaxIntervalSeconds < 0 {
		b.SplitAfter = 0
	}
	return b
}

// excluded reports whether the sample matches the exclusion list
// (case-insensitive substring on app or title; DESIGN.md §9).
func (b *Builder) excluded(app, title string) bool {
	appLower := strings.ToLower(app)
	titleLower := strings.ToLower(title)
	for _, p := range b.Exclude {
		p = strings.ToLower(strings.TrimSpace(p))
		if p == "" {
			continue
		}
		if strings.Contains(appLower, p) || strings.Contains(titleLower, p) {
			return true
		}
	}
	return false
}

// desiredState maps a sample to the interval identity it belongs to.
// Excluded samples collapse to app:"excluded", title:"" — the timing is
// kept so coverage (§14-1) stays honest, but nothing about which app or
// title it was survives. Consecutive excluded samples merge into one
// interval even across different underlying apps.
func (b *Builder) desiredState(s Sample) (kind, app, title, reason string) {
	if s.Locked {
		return kindAFK, "", "", "lock"
	}
	if s.Idle >= b.AFKThreshold {
		return kindAFK, "", "", "idle"
	}
	if b.excluded(s.App, s.Title) {
		return kindForeground, appExcluded, "", ""
	}
	app = s.App
	if app == "" {
		app = appNone
	}
	return kindForeground, app, truncateRunes(s.Title, maxTitleRunes), ""
}

// Observe feeds one sample and returns any records completed by it
// (usually none, one on a change, occasionally a split cut).
func (b *Builder) Observe(s Sample) []Record {
	s.At = s.At.Truncate(time.Second)
	if s.Idle < 0 {
		s.Idle = 0
	}
	// Clock set backwards: ignore samples until time catches up, rather
	// than emitting out-of-order intervals with colliding keys.
	if b.started && s.At.Before(b.lastAt) {
		return nil
	}
	kind, app, title, reason := b.desiredState(s)
	active := kind == kindForeground && s.Idle < b.ActiveThreshold

	var out []Record

	// Sleep/suspend/clock jump: the agent was not observing during the
	// gap, so close at the last observed sample and start fresh. The gap
	// stays an unknown blank instead of being claimed as foreground/afk.
	gap := b.started && b.MaxGap > 0 && s.At.Sub(b.lastAt) > b.MaxGap
	if gap && b.cur != nil {
		if rec, ok := b.closeAt(b.lastAt); ok {
			out = append(out, rec)
		}
	}

	if b.cur == nil {
		// First sample (or first after a gap): start here. Never backdate
		// before observation began, even if idle is already large.
		b.cur = &openInterval{kind: kind, app: app, title: title, reason: reason, start: s.At, inputActive: active}
		b.lastAt = s.At
		b.started = true
		return out
	}

	same := b.cur.kind == kind && b.cur.app == app && b.cur.title == title
	// Note: afk reason changes (idle -> lock) do not split the interval;
	// the first reason is kept.
	if same {
		b.cur.inputActive = b.cur.inputActive || active
		if b.SplitAfter > 0 && s.At.Sub(b.cur.start) >= b.SplitAfter {
			if rec, ok := b.closeAt(s.At); ok {
				out = append(out, rec)
			}
			b.cur = &openInterval{kind: kind, app: app, title: title, reason: reason, start: s.At, inputActive: active}
		}
		b.lastAt = s.At
		return out
	}

	// State change: work out where the boundary is.
	boundary := s.At
	switch {
	case kind == kindAFK && reason == "idle":
		// Retroactive trim: the user actually stopped at last input,
		// not when the 5-minute threshold crossed (§7; RescueTime does the
		// same).
		boundary = s.At.Add(-s.Idle)
	case b.cur.kind == kindAFK && kind == kindForeground:
		// Input resumed Idle ago. But if the previous sample was still
		// locked/afk, resumption cannot predate it.
		boundary = s.At.Add(-s.Idle)
		if boundary.Before(b.lastAt) {
			boundary = b.lastAt
		}
	}
	if boundary.Before(b.cur.start) {
		boundary = b.cur.start
	}
	if boundary.After(s.At) {
		boundary = s.At
	}
	if rec, ok := b.closeAt(boundary); ok {
		out = append(out, rec)
	}
	b.cur = &openInterval{kind: kind, app: app, title: title, reason: reason, start: boundary, inputActive: active}
	b.lastAt = s.At
	return out
}

// Close ends the open interval at end (agent shutdown). It returns the
// final record, if any. After Close the Builder can be reused; the next
// Observe starts a fresh interval.
func (b *Builder) Close(end time.Time) []Record {
	b.started = false
	if b.cur == nil {
		return nil
	}
	end = end.Truncate(time.Second)
	if rec, ok := b.closeAt(end); ok {
		return []Record{rec}
	}
	return nil
}

// closeAt emits the open interval ending at end and clears it.
// Zero/negative-length intervals are dropped: they carry no time and
// would risk idempotency-key collisions.
func (b *Builder) closeAt(end time.Time) (Record, bool) {
	cur := b.cur
	b.cur = nil
	if cur == nil || !end.After(cur.start) {
		return Record{}, false
	}
	keyApp := cur.app
	if cur.kind == kindAFK {
		keyApp = "afk"
	}
	rec := Record{
		Device:         b.Device,
		Source:         "pc-agent",
		Kind:           cur.kind,
		Start:          cur.start,
		End:            end,
		App:            cur.app,
		Title:          cur.title,
		InputActive:    cur.inputActive,
		Passive:        false,
		SchemaVersion:  1,
		IdempotencyKey: b.Device + ":" + cur.start.Format(time.RFC3339) + ":" + keyApp,
	}
	if cur.kind == kindAFK && cur.reason != "" {
		rec.Meta = map[string]string{"reason": cur.reason}
	}
	return rec, true
}

// truncateRunes cuts s to at most limit runes (not bytes), so
// multi-byte titles are never split mid-character.
func truncateRunes(s string, limit int) string {
	if utf8.RuneCountInString(s) <= limit {
		return s
	}
	return string([]rune(s)[:limit])
}
