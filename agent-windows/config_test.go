// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

package main

import (
	"path/filepath"
	"strings"
	"testing"
)

func TestParseConfigDefaults(t *testing.T) {
	cfg, err := parseConfig([]byte(`{
		"device": "win-laptop",
		"endpoint": "https://activity.example.workers.dev/",
		"token": "secret-token",
		"exclude": ["1Password", "  "]
	}`))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Endpoint != "https://activity.example.workers.dev" {
		t.Errorf("endpoint trailing slash not trimmed: %q", cfg.Endpoint)
	}
	if cfg.PollSeconds != 3 || cfg.FlushSeconds != 300 || cfg.HeartbeatSeconds != 900 ||
		cfg.AFKSeconds != 300 || cfg.MaxIntervalSeconds != 300 || cfg.QueueMaxLines != 50000 {
		t.Errorf("defaults wrong: %+v", cfg)
	}
	if len(cfg.Exclude) != 1 || cfg.Exclude[0] != "1Password" {
		t.Errorf("empty exclude pattern not dropped: %v", cfg.Exclude)
	}
}

func TestParseConfigRejectsBadInput(t *testing.T) {
	cases := map[string]string{
		"missing device":    `{"endpoint":"https://x.example","token":"t"}`,
		"device with colon": `{"device":"win:home","endpoint":"https://x.example","token":"t"}`,
		"bad endpoint":      `{"device":"win-home","endpoint":"not a url","token":"t"}`,
		"placeholder token": `{"device":"win-home","endpoint":"https://x.example","token":"REPLACE_WITH_DEVICE_TOKEN"}`,
		"missing token":     `{"device":"win-home","endpoint":"https://x.example"}`,
		"poll too fast":     `{"device":"win-home","endpoint":"https://x.example","token":"t","poll_seconds":0,"flush_seconds":1}`,
		"unknown field":     `{"device":"win-home","endpoint":"https://x.example","token":"t","poll_second":3}`,
		"not json":          `{`,
	}
	for name, data := range cases {
		if _, err := parseConfig([]byte(data)); err == nil {
			t.Errorf("%s: parseConfig succeeded, want error", name)
		}
	}
	// The placeholder-token error must not echo any token value.
	_, err := parseConfig([]byte(cases["placeholder token"]))
	if err == nil || strings.Contains(err.Error(), "REPLACE_WITH_DEVICE_TOKEN") {
		t.Errorf("placeholder error = %v", err)
	}
}

func TestResolveQueueDir(t *testing.T) {
	if got := resolveQueueDir(`D:\queue`, `C:\Users\t\AppData\Local`, `C:\agent`); got != `D:\queue` {
		t.Errorf("override = %q", got)
	}
	want := filepath.Join(`C:\Users\t\AppData\Local`, "activity-log")
	if got := resolveQueueDir("", `C:\Users\t\AppData\Local`, `C:\agent`); got != want {
		t.Errorf("localappdata = %q, want %q", got, want)
	}
	if got := resolveQueueDir("", "", `C:\agent`); got != `C:\agent` {
		t.Errorf("fallback = %q", got)
	}
}
