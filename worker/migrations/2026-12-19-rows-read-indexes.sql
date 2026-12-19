-- Copyright 2026 Fialuxe
-- SPDX-License-Identifier: Apache-2.0
--
-- D1 rows_read fix (2026-12-19): overlap queries scanned each
-- device's whole history through (device, start_ms). These indexes
-- bound them to records ending after the window starts, and make
-- retention pruning a range scan. Safe to re-run; also in schema.sql.
CREATE INDEX IF NOT EXISTS idx_records_device_end
  ON records (device, end_ms, start_ms);
CREATE INDEX IF NOT EXISTS idx_records_start
  ON records (start_ms);
