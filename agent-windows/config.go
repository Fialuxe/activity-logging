// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
)

// Config is the on-disk config.json next to the exe. Only Device, Endpoint
// and Token are required; the rest have defaults tuned to DESIGN.md
// (poll 2-5s in §5, batch send, heartbeat for the dead-man switch §14-2).
type Config struct {
	// Device is the terminal ID used in every record, e.g.
	// "win-home", "win-laptop", "win-desktop" (DESIGN.md §3, §4).
	Device string `json:"device"`
	// Endpoint is the base URL of the ingest Worker, without a path:
	// records go to {endpoint}/ingest, liveness to {endpoint}/heartbeat.
	Endpoint string `json:"endpoint"`
	// Token is the per-device write-only token (DESIGN.md §9). It is sent
	// as a Bearer token and never logged.
	Token string `json:"token"`
	// PollSeconds is the foreground sampling interval. Default 3.
	PollSeconds int `json:"poll_seconds"`
	// Exclude holds case-insensitive substrings matched against the exe
	// base name and the window title (DESIGN.md §9). Matching intervals
	// are recorded as app:"excluded" with an empty title, so the time is
	// accounted for but nothing about the content is kept.
	Exclude []string `json:"exclude"`

	// Optional tuning. Zero means "use the default".
	FlushSeconds       int    `json:"flush_seconds"`        // default 300 (5 min)
	HeartbeatSeconds   int    `json:"heartbeat_seconds"`    // default 900 (15 min)
	AFKSeconds         int    `json:"afk_seconds"`          // default 300 (5 min idle)
	MaxIntervalSeconds int    `json:"max_interval_seconds"` // default 300; -1 disables splitting
	QueueMaxLines      int    `json:"queue_max_lines"`      // default 50000
	QueueDir           string `json:"queue_dir"`            // default %LOCALAPPDATA%\activity-log
}

const tokenPlaceholder = "REPLACE_WITH_DEVICE_TOKEN"

// applyDefaults fills zero fields and normalizes values. It is separate
// from Validate so tests can check each stage.
func (c *Config) applyDefaults() {
	c.Device = strings.TrimSpace(c.Device)
	c.Endpoint = strings.TrimRight(strings.TrimSpace(c.Endpoint), "/")
	c.Token = strings.TrimSpace(c.Token)
	if c.PollSeconds == 0 {
		c.PollSeconds = 3
	}
	if c.FlushSeconds == 0 {
		c.FlushSeconds = 300
	}
	if c.HeartbeatSeconds == 0 {
		c.HeartbeatSeconds = 900
	}
	if c.AFKSeconds == 0 {
		c.AFKSeconds = 300
	}
	if c.MaxIntervalSeconds == 0 {
		c.MaxIntervalSeconds = 300
	}
	if c.QueueMaxLines == 0 {
		c.QueueMaxLines = 50000
	}
	// Drop empty exclude patterns; they would match everything.
	exclude := c.Exclude[:0]
	for _, p := range c.Exclude {
		if strings.TrimSpace(p) != "" {
			exclude = append(exclude, p)
		}
	}
	c.Exclude = exclude
}

// Validate checks the fields the agent cannot run without. Error
// messages name the config field to fix and never echo the token.
func (c *Config) Validate() error {
	if c.Device == "" {
		return errors.New("config: device is empty (set e.g. \"win-home\")")
	}
	if strings.ContainsAny(c.Device, " \t\r\n:") {
		return fmt.Errorf("config: device %q must not contain spaces or ':' (it is part of the idempotency key)", c.Device)
	}
	if c.Endpoint == "" {
		return errors.New("config: endpoint is empty")
	}
	u, err := url.Parse(c.Endpoint)
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" {
		return fmt.Errorf("config: endpoint %q is not a valid http(s) URL", c.Endpoint)
	}
	if c.Token == "" || c.Token == tokenPlaceholder {
		return errors.New("config: token is not set (replace the placeholder with this device's write token)")
	}
	if c.PollSeconds < 1 || c.PollSeconds > 60 {
		return fmt.Errorf("config: poll_seconds %d out of range 1..60", c.PollSeconds)
	}
	if c.FlushSeconds < 10 {
		return fmt.Errorf("config: flush_seconds %d is too small (min 10)", c.FlushSeconds)
	}
	if c.HeartbeatSeconds < 30 {
		return fmt.Errorf("config: heartbeat_seconds %d is too small (min 30)", c.HeartbeatSeconds)
	}
	if c.AFKSeconds < 30 {
		return fmt.Errorf("config: afk_seconds %d is too small (min 30)", c.AFKSeconds)
	}
	if c.QueueMaxLines < 100 {
		return fmt.Errorf("config: queue_max_lines %d is too small (min 100)", c.QueueMaxLines)
	}
	return nil
}

// parseConfig decodes config JSON strictly: an unknown field is almost
// certainly a typo (e.g. "poll_second"), and silently ignoring it would
// leave the agent running with different settings than intended.
func parseConfig(data []byte) (Config, error) {
	var cfg Config
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&cfg); err != nil {
		return Config{}, fmt.Errorf("config: %w", err)
	}
	cfg.applyDefaults()
	if err := cfg.Validate(); err != nil {
		return Config{}, err
	}
	return cfg, nil
}

// loadConfig reads and parses config.json at path.
func loadConfig(path string) (Config, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return Config{}, fmt.Errorf("read config: %w (copy config.example.json to config.json next to the exe and edit it)", err)
	}
	return parseConfig(data)
}

// resolveQueueDir picks where queue.jsonl and agent.log live:
// an explicit override wins, then %LOCALAPPDATA%\activity-log, then the
// exe directory (portable use, e.g. a shared or roaming PC profile
// where LOCALAPPDATA may not persist; DESIGN.md §4).
func resolveQueueDir(override, localAppData, exeDir string) string {
	if override != "" {
		return override
	}
	if localAppData != "" {
		return filepath.Join(localAppData, "activity-log")
	}
	return exeDir
}
