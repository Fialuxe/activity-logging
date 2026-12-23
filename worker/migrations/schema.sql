-- Copyright 2026 Fialuxe
-- SPDX-License-Identifier: Apache-2.0

-- Activity-logging base (DESIGN.md sections 3, 6, 14).
-- Apply with:
--   wrangler d1 execute activity-logging --remote --file=migrations/schema.sql
-- (drop --remote for the local dev database). Safe to re-run.

-- Raw activity records, common ingest schema (section 3). One row per
-- record; idempotency_key is unique so agent retries never duplicate.
CREATE TABLE IF NOT EXISTS records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  device TEXT NOT NULL,
  source TEXT,
  kind TEXT,
  start_ms INTEGER NOT NULL,
  end_ms INTEGER NOT NULL,
  app TEXT,
  title TEXT,
  domain TEXT,
  project TEXT,
  input_active INTEGER,           -- 1 / 0 / NULL (unknown)
  passive INTEGER NOT NULL DEFAULT 0,
  schema_version INTEGER NOT NULL DEFAULT 1,
  clock_offset_ms INTEGER,        -- received_at - device sent_at (14-4)
  idempotency_key TEXT NOT NULL UNIQUE,
  meta TEXT,                      -- JSON, source-specific extras
  received_at_ms INTEGER NOT NULL
);
-- Overlap queries (device = ? AND end_ms > ? AND start_ms < ?) must
-- scan only records ending after the window starts, not the device's
-- whole history (D1 rows_read budget, 2026-12-19).
CREATE INDEX IF NOT EXISTS idx_records_device_end
  ON records (device, end_ms, start_ms);
-- Retention pruning scans only raw events. A partial index keeps
-- foreground/tab/session rows (the bulk kept indefinitely) out of it.
CREATE INDEX IF NOT EXISTS idx_records_event_start
  ON records (start_ms) WHERE kind = 'event';

-- Dead-man switch state (section 14-2): one row per known device.
CREATE TABLE IF NOT EXISTS devices (
  device TEXT PRIMARY KEY,
  last_heartbeat_ms INTEGER,
  last_ingest_ms INTEGER
);

-- Computed blocks per device-day, with calendar write state so the
-- 5-minute cron split can resume idempotently (section 6).
-- block is the JSON block object from blocks.js; block_key is the
-- deterministic identity also stored on the calendar event.
CREATE TABLE IF NOT EXISTS blocks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  device TEXT NOT NULL,
  date TEXT NOT NULL,             -- YYYY-MM-DD, JST
  block_key TEXT NOT NULL,
  block TEXT NOT NULL,            -- JSON
  calendar_event_id TEXT,
  written INTEGER NOT NULL DEFAULT 0,
  updated_at_ms INTEGER,
  UNIQUE (device, date, block_key)
);
-- No separate (device, date) index: the UNIQUE (device, date,
-- block_key) index already serves that prefix.

-- Nightly report: per-device coverage (14-1) and silent devices
-- (14-2), one row per date, overwritten by later cron split runs.
CREATE TABLE IF NOT EXISTS daily_reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  date TEXT NOT NULL UNIQUE,      -- YYYY-MM-DD, JST (the day reported)
  report TEXT NOT NULL,           -- JSON
  created_at_ms INTEGER NOT NULL
);

-- Per-device persona config (observed / increase / decrease app lists,
-- blocks.js persona mode), written by PUT /persona from the phone app
-- so the lists can change without a redeploy. config is the JSON
-- config object; absent row = PERSONA_CONFIG env fallback.
CREATE TABLE IF NOT EXISTS persona_configs (
  device TEXT PRIMARY KEY,
  config TEXT NOT NULL,          -- JSON persona config
  updated_at_ms INTEGER NOT NULL
);
