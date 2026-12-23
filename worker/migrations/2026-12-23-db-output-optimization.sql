-- Copyright 2026 Fialuxe
-- SPDX-License-Identifier: Apache-2.0
-- Drop indexes no query uses (write amplification on every ingest),
-- and narrow the retention index to raw events only.
DROP INDEX IF EXISTS idx_records_device_start;
DROP INDEX IF EXISTS idx_blocks_device_date;
DROP INDEX IF EXISTS idx_records_start;
CREATE INDEX IF NOT EXISTS idx_records_event_start
  ON records (start_ms) WHERE kind = 'event';
