-- Copyright 2026 Fialuxe
-- SPDX-License-Identifier: Apache-2.0

-- Per-device persona config table (PUT /persona quick change).
-- Also part of schema.sql; this file applies it alone to a database
-- created before the table existed:
--   wrangler d1 execute activity-logging --remote \
--     --file=migrations/persona_configs.sql
-- Safe to re-run.
CREATE TABLE IF NOT EXISTS persona_configs (
  device TEXT PRIMARY KEY,
  config TEXT NOT NULL,          -- JSON persona config
  updated_at_ms INTEGER NOT NULL
);
