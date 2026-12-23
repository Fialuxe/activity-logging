// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Activity-logging base — receiving/processing Worker
 * (DESIGN.md sections 3, 6, 7, 9, 14, 16 server items).
 *
 * Storage: Cloudflare D1, binding DB (see migrations/schema.sql).
 *   records       raw activity records (common ingest schema)
 *   devices       heartbeat / ingest dead-man-switch state
 *   blocks        computed blocks + calendar write state
 *   daily_reports nightly coverage + silent-device report
 *
 * Endpoints:
 *   POST /ingest          per-device write token
 *   POST /heartbeat       per-device write token
 *   GET  /health/devices  read token
 *   GET  /records         read token (?device&from&to&limit)
 *   GET  /blocks          read token (?device&date)
 *   GET  /report/latest   read token
 *   GET  /status          device write token (?device=...); own
 *                         device's last ingest/heartbeat, recent
 *                         coverage, silent-device names, and calendar
 *                         writer state. This is the app-facing status
 *                         view (2026-12-18 decision: calendar writing
 *                         is server-only, the app shows server status
 *                         instead of writing events itself). Scoped to
 *                         the caller's device so no broad read token
 *                         ever ships in an app (section 9).
 * Cron (wrangler.toml): twice daily from 00:00 and 12:00 JST, with
 * split runs every 15 minutes through :45. The 00:00 window finalizes
 * yesterday; the 12:00 window reflects the current morning. Each run
 * computes blocks per device, stores them, writes the calendar when
 * configured (max 40 inserts per run, section 6), and stores the
 * coverage + silent-device report. Re-runs are idempotent, so the
 * noon reflection is rewritten in place as the day completes.
 *
 * Secrets (wrangler secret put, never in code):
 *   DEVICE_TOKENS  JSON map device -> write token, e.g.
 *                  {"win-home":"...","android":"..."}
 *   WRITE_TOKEN    legacy single write token, mapped to device
 *                  "android" (ScreenTime Bridge compatibility)
 *   READ_TOKEN     read-only token for Mu
 *   EXCLUDE_PATTERNS  optional JSON array of substrings; records whose
 *                  title or domain contains one are dropped (section 9)
 *   GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET / GOOGLE_REFRESH_TOKEN /
 *   CALENDAR_IDS / DEVICE_GROUPS — optional calendar writer config
 *                  (see calendar.js and README.md). Absent = disabled.
 *
 * Token separation (section 9): a device token can only write that
 * device's data and can never read history; the read token cannot
 * write.
 */

import {makeBlocks, linkRelatedBlocks, phoneCalendarViews} from './blocks.js';
import {
  calendarConfig, getAccessToken, resolveCalendarId,
  syncBlocksToCalendar, blockKey,
  MAX_INSERTS_PER_RUN,
} from './calendar.js';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_RECORDS_PER_INGEST = 2000;
const MAX_RECORDS_PER_QUERY = 5000;
const SILENT_THRESHOLD_MS = 26 * 3600_000;
const JST_OFFSET_MS = 9 * 3600_000;

/**
 * Returns a JSON response.
 * @param {!Object} obj
 * @param {number=} status
 * @return {!Response}
 */
function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {'content-type': 'application/json; charset=utf-8'},
  });
}

/**
 * Returns a JSON error response.
 * @param {number} status
 * @param {string} message
 * @return {!Response}
 */
function errorResponse(status, message) {
  return jsonResponse({error: message}, status);
}

/**
 * Extracts the bearer token from the Authorization header.
 * @param {!Request} request
 * @return {?string}
 */
function bearerToken(request) {
  const header = request.headers.get('authorization') || '';
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

/**
 * Constant-time token comparison. Fails closed when unconfigured.
 * @param {?string} provided
 * @param {?string} expected
 * @return {boolean}
 */
function tokenEquals(provided, expected) {
  if (!provided || !expected) return false;
  if (provided.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= provided.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * Parses DEVICE_TOKENS plus the legacy WRITE_TOKEN into a map of
 * device -> array of accepted write tokens.
 * @param {!Object} env
 * @return {!Map<string, !Array<string>>}
 */
export function deviceTokenMap(env) {
  const map = new Map();
  if (env.DEVICE_TOKENS) {
    try {
      const parsed = JSON.parse(env.DEVICE_TOKENS);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [device, token] of Object.entries(parsed)) {
          if (typeof token === 'string' && token.length > 0) {
            map.set(device, [token]);
          }
        }
      }
    } catch {
      // Malformed secret: no device tokens, fail closed below.
    }
  }
  if (env.WRITE_TOKEN) {
    const existing = map.get('android') || [];
    if (!existing.includes(env.WRITE_TOKEN)) {
      existing.push(env.WRITE_TOKEN);
    }
    map.set('android', existing);
  }
  return map;
}

/**
 * Whether the request carries a write token for exactly this device.
 * @param {!Request} request
 * @param {!Object} env
 * @param {string} device
 * @return {boolean}
 */
function isDeviceAuthorized(request, env, device) {
  const provided = bearerToken(request);
  const tokens = deviceTokenMap(env).get(device) || [];
  return tokens.some((token) => tokenEquals(provided, token));
}

/**
 * Whether the request carries the read token.
 * @param {!Request} request
 * @param {!Object} env
 * @return {boolean}
 */
function isReadAuthorized(request, env) {
  return tokenEquals(bearerToken(request), env.READ_TOKEN);
}

/**
 * Validates a "YYYY-MM-DD" date string, including calendar validity.
 * @param {*} s
 * @return {boolean}
 */
function isValidDateString(s) {
  if (typeof s !== 'string' || !DATE_RE.test(s)) return false;
  const d = new Date(s + 'T00:00:00Z');
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/**
 * JST day window [startMs, endMs) for a "YYYY-MM-DD" date.
 * @param {string} date
 * @return {{startMs: number, endMs: number}}
 */
export function jstDayWindow(date) {
  const startMs = Date.parse(date + 'T00:00:00+09:00');
  return {startMs, endMs: startMs + 24 * 3600_000};
}

/**
 * "YYYY-MM-DD" of an epoch-ms instant in JST.
 * @param {number} ms
 * @return {string}
 */
export function jstDateString(ms) {
  return new Date(ms + JST_OFFSET_MS).toISOString().slice(0, 10);
}

/**
 * Parses a time given as epoch ms number, numeric string, ISO string,
 * or "YYYY-MM-DD" (JST midnight).
 * @param {*} value
 * @return {?number}
 */
function parseTimeMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string' || value.length === 0) return null;
  if (/^\d+$/.test(value)) return Number(value);
  if (DATE_RE.test(value)) return Date.parse(value + 'T00:00:00+09:00');
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

/**
 * Extracts the hostname from a URL or domain-ish string.
 * @param {*} value
 * @return {?string}
 */
function hostnameOf(value) {
  if (typeof value !== 'string' || value.length === 0) return null;
  try {
    return new URL(value).hostname || null;
  } catch {
    // Bare "example.com/path" form.
    const host = value.split('/')[0].split('?')[0].trim().toLowerCase();
    return host && host.includes('.') ? host : null;
  }
}

/**
 * Parses EXCLUDE_PATTERNS (JSON array of substrings, section 9).
 * @param {!Object} env
 * @return {!Array<string>} Lowercased non-empty patterns.
 */
function excludePatterns(env) {
  if (!env.EXCLUDE_PATTERNS) return [];
  try {
    const parsed = JSON.parse(env.EXCLUDE_PATTERNS);
    if (!Array.isArray(parsed)) return [];
    return parsed
        .filter((p) => typeof p === 'string' && p.length > 0)
        .map((p) => p.toLowerCase());
  } catch {
    return [];
  }
}

/**
 * Validates and normalizes one incoming record for storage, applying
 * the section 9 privacy rules: full URLs are stripped to their domain
 * unless meta.allow_full_url is true.
 * @param {*} raw Incoming record.
 * @param {string} device Batch device (records must match it).
 * @param {?number} batchClockOffsetMs received - sent_at, or null.
 * @param {number} receivedAtMs
 * @return {{record: ?Object, error: ?string}}
 */
function normalizeIncoming(raw, device, batchClockOffsetMs, receivedAtMs) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return {record: null, error: 'record must be an object'};
  }
  if (raw.device !== undefined && raw.device !== device) {
    return {record: null, error: 'record.device does not match batch device'};
  }
  const startMs = parseTimeMs(raw.start_ms ?? raw.start);
  const rawEndMs = parseTimeMs(raw.end_ms ?? raw.end);
  if (startMs === null || rawEndMs === null) {
    return {record: null, error: 'start/end must be ISO strings or epoch ms'};
  }
  if (rawEndMs < startMs) {
    return {record: null, error: 'end is before start'};
  }
  // Provisional records (e.g. today's ongoing phone session closed at
  // day end by the collector) must never end in the future.
  const endMs = Math.max(startMs, Math.min(rawEndMs, receivedAtMs));
  for (const field of ['source', 'kind', 'app', 'title', 'domain',
    'project', 'idempotency_key']) {
    if (raw[field] !== undefined && raw[field] !== null &&
        typeof raw[field] !== 'string') {
      return {record: null, error: field + ' must be a string'};
    }
  }
  let meta = (raw.meta && typeof raw.meta === 'object' &&
      !Array.isArray(raw.meta)) ? {...raw.meta} : {};
  // Calendar presence contract: only probable leave/return
  // against a scheduled event, no coordinates. Whitelist meta
  // at ingest so a buggy collector cannot store place data the
  // contract says never leaves the phone.
  const isCalendarPresence = raw.source === 'calendar-presence';
  if (isCalendarPresence) {
    const allowed = {};
    for (const field of ['event_type', 'calendar_event_ref',
      'event_title', 'confidence', 'scheduled_start',
      'scheduled_end']) {
      if (meta[field] !== undefined) allowed[field] = meta[field];
    }
    meta = allowed;
  }
  // Privacy: domain only by default (section 9). A full URL may arrive
  // as meta.url, record.url, or stuffed into domain; keep it only when
  // the record explicitly allows it.
  const fullUrl = typeof meta.url === 'string' ? meta.url :
      (typeof raw.url === 'string' ? raw.url : null);
  let domain = hostnameOf(raw.domain) || hostnameOf(fullUrl);
  if (fullUrl && meta.allow_full_url === true) {
    meta.url = fullUrl;
  } else {
    delete meta.url;
  }
  if (raw.domain && !domain) domain = null;
  const schemaVersion = Number.isInteger(raw.schema_version) ?
      raw.schema_version : 1;
  const clockOffsetMs = Number.isFinite(raw.clock_offset_ms) ?
      Math.round(raw.clock_offset_ms) : batchClockOffsetMs;
  const isAnnotation = raw.source === 'muse-annotation';
  const idempotencyKey = raw.idempotency_key || (isAnnotation ?
      [device, jstDateString(startMs), startMs, endMs,
        'muse-annotation'].join(':') :
      isCalendarPresence ?
      // Two scheduled places left in the same minute share
      // start/app/title; the event ref keeps both records.
      [device, startMs, endMs, 'calendar-presence',
        meta.calendar_event_ref || '', meta.event_type || '']
          .join(':') :
      [device, startMs, endMs, raw.app || '', raw.title || '', domain || '']
          .join(':'));
  return {
    error: null,
    record: {
      device,
      source: raw.source ?? null,
      kind: raw.kind ?? (isAnnotation ? 'annotation' :
          isCalendarPresence ? 'event' : 'foreground'),
      start_ms: startMs,
      end_ms: endMs,
      app: raw.app ?? (isAnnotation ? 'Muse' :
          isCalendarPresence ? '予定場所' : null),
      title: raw.title ?? null,
      domain,
      project: raw.project ?? null,
      input_active: raw.input_active === undefined ||
          raw.input_active === null ? null : (raw.input_active ? 1 : 0),
      passive: (raw.passive || isAnnotation || isCalendarPresence) ? 1 : 0,
      schema_version: schemaVersion,
      clock_offset_ms: clockOffsetMs,
      idempotency_key: idempotencyKey,
      meta: JSON.stringify(meta),
      received_at_ms: receivedAtMs,
    },
  };
}

/**
 * Whether a normalized record matches the exclusion list (title or
 * domain substring, case-insensitive).
 * @param {!Object} record
 * @param {!Array<string>} patterns Lowercased.
 * @return {boolean}
 */
function isExcluded(record, patterns) {
  if (patterns.length === 0) return false;
  const title = (record.title || '').toLowerCase();
  const domain = (record.domain || '').toLowerCase();
  return patterns.some((p) => title.includes(p) || domain.includes(p));
}

const TRIVIAL_ACKS = new Set([
  'ok', 'okay', 'yes', 'no', 'y', 'n', 'thanks', 'thank you',
  'continue',
  'はい', 'うん', 'おけ', '了解', 'りょうかい', 'ありがとう',
  'ありがとうございます', 'お願いします', 'おねがいします',
  'やって', '続けて', 'つづけて',
]);

/**
 * Injected/system prompt heads ("[Subagent hand-back]...",
 * usage-limit reset notices, compaction summaries). Bracketed
 * tags match by tag name only, so "[bug] fix the login" stays
 * substantive. Mirrors blocks.js / claude_activity_hook.py.
 */
const INJECTED_TITLE_RE = new RegExp(
    '^(?:\\[(?:subagent[^\\]]*|request interrupted[^\\]]*|' +
    'system[^\\]]*|task notification[^\\]]*|' +
    'local command[^\\]]*|command[^\\]]*|image[^\\]]*|' +
    'screenshot[^\\]]*|interrupted[^\\]]*)\\]|' +
    'your (?:claude\\.ai )?(?:usage )?limit ' +
    '(?:has reset|will reset|resets)\\b|' +
    'you(?:\'ve| have) (?:hit|reached) your (?:usage )?limit\\b|' +
    'this session is being continued from a previous ' +
    'conversation\\b|' +
    'caveat: the messages below were generated by the user ' +
    'while running local commands\\b)', 'i');

/**
 * Whether a title says nothing about the session: slash commands,
 * shell escapes, bare paths/URLs/filenames, short acknowledgements,
 * injected system notices. Mirrors is_trivial_title in
 * claude-hooks/claude_activity_hook.py and blocks.js; keep all
 * three in step. Used only to decide whether a re-ingested
 * substantive title may replace a stored trivial one.
 * @param {?string} title
 * @return {boolean}
 */
function isTrivialTitle(title) {
  if (!title) return true;
  const line = title.trim();
  if (!line || line.startsWith('<') || line.startsWith('!')) return true;
  if (INJECTED_TITLE_RE.test(line)) return true;
  if (/^\/[A-Za-z][\w-]*(\s+\S.*)?$/.test(line)) return true;
  if (/^(?:\/|~\/|\.\/|\.\.\/|[A-Za-z]:[\\/])\S*$/.test(line)) return true;
  if (/^https?:\/\/\S+$/.test(line)) return true;
  if (/^[\w.-]+\.[A-Za-z0-9]{1,8}$/.test(line)) return true;
  const normalized = line.replace(/^[。.!！?？、,\s　]+|[。.!！?？、,\s　]+$/g, '')
      .toLowerCase();
  return TRIVIAL_ACKS.has(normalized) || normalized.length <= 2;
}

/**
 * Upserts a devices row, updating one timestamp column.
 * @param {!Object} env
 * @param {string} device
 * @param {string} column 'last_heartbeat_ms' | 'last_ingest_ms'
 * @param {number} atMs
 * @return {!Promise<void>}
 */
const TOUCH_COARSEN_MS = 5 * 60_000;

async function touchDevice(env, device, column, atMs) {
  // D1 write budget: heartbeat/ingest timestamps only feed a 26h
  // dead-man switch and a status display, so coarsen to 5 minutes.
  // A read is ~1000x cheaper than a write; skip the write entirely
  // when the stored value is fresh enough.
  const row = await env.DB.prepare(
      `SELECT ${column} AS v FROM devices WHERE device = ?`)
      .bind(device).first();
  if (row && row.v !== null && atMs - row.v < TOUCH_COARSEN_MS) return;
  await env.DB.prepare(
      `INSERT INTO devices (device, ${column}) VALUES (?, ?)
       ON CONFLICT(device) DO UPDATE SET ${column} = excluded.${column}`)
      .bind(device, atMs).run();
}

/**
 * Reads a JSON request body object, or returns null.
 * @param {!Request} request
 * @return {!Promise<?Object>}
 */
async function readJsonObject(request) {
  try {
    const body = await request.json();
    return (body && typeof body === 'object' && !Array.isArray(body)) ?
        body : null;
  } catch {
    return null;
  }
}


/**
 * Merges meta.context of stored and incoming records (union of
 * prompt/file lists) so re-harvesting backfills daily-report
 * context onto older records. Legacy tools/commands are stripped
 * from the stored context on merge.
 * @param {string} storedMeta JSON text.
 * @param {string} incomingMeta JSON text.
 * @return {?string} Merged meta JSON, or null when unchanged.
 */
function mergedMetaJson(storedMeta, incomingMeta) {
  let stored; let incoming;
  try {
    stored = JSON.parse(storedMeta || '{}');
    incoming = JSON.parse(incomingMeta || '{}');
  } catch { return null; }
  const inc = incoming.context;
  if (!inc || typeof inc !== 'object') return null;
  const cur = (stored.context && typeof stored.context === 'object') ?
      stored.context : {};
  const union = (a, b, cap) => {
    const out = [...(Array.isArray(a) ? a : [])];
    for (const item of Array.isArray(b) ? b : []) {
      if (!out.includes(item)) out.push(item);
    }
    return out.slice(0, cap);
  };
  const merged = {
    cwd: cur.cwd || inc.cwd || undefined,
    // Injected/trivial heads stored by older hooks are dropped on
    // merge, so a re-harvest cleans the context it touches.
    prompts: union(cur.prompts, inc.prompts, 12)
        .filter((p) => typeof p === 'string' && !isTrivialTitle(p)),
    prompt_count: Math.max(cur.prompt_count || 0,
        inc.prompt_count || 0) || undefined,
    files: union(cur.files, inc.files, 20),
  };
  if (JSON.stringify(merged) === JSON.stringify(cur)) return null;
  return JSON.stringify({...stored, context: merged});
}

/**
 * POST /ingest (device write token). Body:
 * {device, sent_at, records: [...]}. Invalid records are rejected
 * individually (counted, with reasons) so one bad record cannot block
 * an agent's retry queue forever; excluded records are dropped and
 * counted; duplicates are ignored by idempotency_key, except that a
 * re-sent record replaces the stored end (provisional same-day
 * records, DESIGN.md section 16-2: the phone re-sends today as it
 * grows, and the ongoing session's end must not freeze at the first
 * send). Replacement also allows shrinking: a collector that once
 * closed an ongoing session at day end (phantom stretch) is
 * corrected by its own later, capped re-send instead of the false
 * end being kept forever by an extend-only rule. A re-sent record
 * also backfills title when the stored title is null (records sent
 * before a collector captured titles, e.g. Claude Code prompt heads,
 * are fixed by re-running its harvest), and a substantive title
 * replaces a stored trivial one ("/exit", "!build.sh", a bare path)
 * so re-harvesting fixes sessions titled by their first command. A
 * stored substantive title is never overwritten, and a trivial
 * incoming title never replaces anything.
 * @param {!Request} request
 * @param {!Object} env
 * @return {!Promise<!Response>}
 */
async function handleIngest(request, env) {
  const body = await readJsonObject(request);
  if (!body || typeof body.device !== 'string' || !body.device) {
    return errorResponse(400, 'body.device must be a non-empty string');
  }
  if (!isDeviceAuthorized(request, env, body.device)) {
    return errorResponse(401, 'unauthorized');
  }
  if (!Array.isArray(body.records)) {
    return errorResponse(400, 'body.records must be an array');
  }
  if (body.records.length > MAX_RECORDS_PER_INGEST) {
    return errorResponse(400,
        `too many records (max ${MAX_RECORDS_PER_INGEST} per batch)`);
  }
  const receivedAtMs = Date.now();
  const sentAtMs = parseTimeMs(body.sent_at);
  const batchClockOffsetMs = sentAtMs === null ?
      null : receivedAtMs - sentAtMs;
  const patterns = excludePatterns(env);
  const accepted = [];
  const errors = [];
  let excluded = 0;
  body.records.forEach((raw, index) => {
    const {record, error} = normalizeIncoming(
        raw, body.device, batchClockOffsetMs, receivedAtMs);
    if (error) {
      if (errors.length < 10) errors.push({index, error});
      return;
    }
    if (isExcluded(record, patterns)) {
      excluded++;
      return;
    }
    accepted.push(record);
  });
  let inserted = 0;
  if (accepted.length > 0) {
    // Title replacement needs the stored title, which SQL cannot
    // judge trivial; look the existing titles up first (chunked to
    // stay under bind-variable limits) and bind the verdict.
    const storedTitles = new Map();
    const storedMetas = new Map();
    const storedEnds = new Map();
    const keys = accepted.map((r) => r.idempotency_key);
    // Stored meta is only needed when an incoming record can merge
    // meta.context; most collectors never send it, so do not haul
    // every stored meta blob back on each whole-day re-send.
    const needsMeta = accepted.some((r) => r.meta.includes('"context"'));
    const lookupStatements = [];
    for (let i = 0; i < keys.length; i += 100) {
      const chunk = keys.slice(i, i + 100);
      lookupStatements.push(env.DB.prepare(
          `SELECT idempotency_key, title, ${needsMeta ? 'meta, ' : ''}` +
          `end_ms FROM records
           WHERE idempotency_key IN (${chunk.map(() => '?').join(',')})`)
          .bind(...chunk));
    }
    for (const {results} of await env.DB.batch(lookupStatements)) {
      for (const row of results) {
        storedTitles.set(row.idempotency_key, row.title);
        if (needsMeta) storedMetas.set(row.idempotency_key, row.meta);
        storedEnds.set(row.idempotency_key, row.end_ms);
      }
    }
    // D1 write budget: collectors re-send the whole day on every
    // sync (thousands of records). Only issue a write statement for
    // records that are new or actually change (end, title backfill/
    // replacement, meta merge); unchanged re-sends cost zero writes.
    // Within-batch duplicates collapse to the last copy.
    const deduped = [...new Map(
        accepted.map((r) => [r.idempotency_key, r])).values()];
    const toWrite = deduped.filter((r) => {
      if (!storedEnds.has(r.idempotency_key)) return true;
      if (storedEnds.get(r.idempotency_key) !== r.end_ms) return true;
      const storedTitle = storedTitles.get(r.idempotency_key);
      if (storedTitle === null && r.title) return true;
      if (r.title && storedTitle !== r.title &&
          (r.source === 'muse-annotation' ||
           (!isTrivialTitle(r.title) && isTrivialTitle(storedTitle)))) {
        return true;
      }
      return mergedMetaJson(storedMetas.get(r.idempotency_key),
          r.meta) !== null;
    });
    const statements = toWrite.map((r) => {
      const mergedMeta = storedMetas.has(r.idempotency_key) ?
          mergedMetaJson(storedMetas.get(r.idempotency_key), r.meta) :
          null;
      const replaceTitle = r.title &&
          storedTitles.has(r.idempotency_key) &&
          storedTitles.get(r.idempotency_key) !== r.title &&
          (r.source === 'muse-annotation' ||
           (!isTrivialTitle(r.title) &&
            isTrivialTitle(storedTitles.get(r.idempotency_key)))) ? 1 : 0;
      return env.DB.prepare(
          `INSERT INTO records
             (device, source, kind, start_ms, end_ms, app, title, domain,
              project, input_active, passive, schema_version,
              clock_offset_ms, idempotency_key, meta, received_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(idempotency_key) DO UPDATE SET
             end_ms = excluded.end_ms,
             title = CASE WHEN ? = 1 THEN excluded.title
                          ELSE COALESCE(records.title, excluded.title)
                     END,
             meta = CASE WHEN ? = 1 THEN excluded.meta
                         ELSE records.meta END,
             received_at_ms = excluded.received_at_ms
           WHERE excluded.end_ms != records.end_ms
              OR (records.title IS NULL AND excluded.title IS NOT NULL)
              OR ? = 1 OR ? = 1`)
          .bind(r.device, r.source, r.kind, r.start_ms, r.end_ms, r.app,
              r.title, r.domain, r.project, r.input_active, r.passive,
              r.schema_version, r.clock_offset_ms, r.idempotency_key,
              mergedMeta || r.meta, r.received_at_ms, replaceTitle,
              mergedMeta ? 1 : 0, replaceTitle, mergedMeta ? 1 : 0);
    });
    const results = statements.length > 0 ?
        await env.DB.batch(statements) : [];
    inserted = results.reduce(
        (sum, res) => sum + ((res.meta && res.meta.changes) || 0), 0);
  }
  await touchDevice(env, body.device, 'last_ingest_ms', receivedAtMs);
  return jsonResponse({
    device: body.device,
    received: body.records.length,
    inserted,
    duplicates: accepted.length - inserted,
    excluded,
    rejected: body.records.length - accepted.length - excluded,
    errors,
    clock_offset_ms: batchClockOffsetMs,
  });
}

/**
 * POST /heartbeat (device write token). Body {device, sent_at}.
 * @param {!Request} request
 * @param {!Object} env
 * @return {!Promise<!Response>}
 */
async function handleHeartbeat(request, env) {
  const body = await readJsonObject(request);
  if (!body || typeof body.device !== 'string' || !body.device) {
    return errorResponse(400, 'body.device must be a non-empty string');
  }
  if (!isDeviceAuthorized(request, env, body.device)) {
    return errorResponse(401, 'unauthorized');
  }
  const receivedAtMs = Date.now();
  const sentAtMs = parseTimeMs(body.sent_at);
  await touchDevice(env, body.device, 'last_heartbeat_ms', receivedAtMs);
  return jsonResponse({
    device: body.device,
    last_heartbeat_ms: receivedAtMs,
    clock_offset_ms: sentAtMs === null ? null : receivedAtMs - sentAtMs,
  });
}

/**
 * All known devices: rows in devices plus devices that have tokens
 * configured but have never been seen (those are silent by definition).
 * @param {!Object} env
 * @return {!Promise<!Array<!Object>>}
 */
async function knownDevices(env) {
  const {results} = await env.DB.prepare(
      'SELECT device, last_heartbeat_ms, last_ingest_ms FROM devices')
      .all();
  const byDevice = new Map(results.map((row) => [row.device, row]));
  for (const device of deviceTokenMap(env).keys()) {
    if (!byDevice.has(device)) {
      byDevice.set(device, {
        device, last_heartbeat_ms: null, last_ingest_ms: null,
      });
    }
  }
  return [...byDevice.values()].sort(
      (a, b) => a.device.localeCompare(b.device));
}

/**
 * Silent = no heartbeat for > 26h, or never (section 14-2).
 * @param {?number} lastHeartbeatMs
 * @param {number} nowMs
 * @return {boolean}
 */
function isSilent(lastHeartbeatMs, nowMs) {
  return lastHeartbeatMs === null || lastHeartbeatMs === undefined ||
      nowMs - lastHeartbeatMs > SILENT_THRESHOLD_MS;
}

/**
 * Latest stored daily report, parsed, or null.
 * @param {!Object} env
 * @return {!Promise<?Object>}
 */
async function latestReport(env) {
  const row = await env.DB.prepare(
      'SELECT date, report, created_at_ms FROM daily_reports ' +
      'ORDER BY date DESC LIMIT 1').first();
  if (!row) return null;
  try {
    return {...JSON.parse(row.report), date: row.date,
      stored_at_ms: row.created_at_ms};
  } catch {
    return null;
  }
}

/**
 * GET /health/devices (read token): per-device heartbeat/ingest,
 * silent flag, and latest coverage when a report exists.
 * @param {!Request} request
 * @param {!Object} env
 * @return {!Promise<!Response>}
 */
async function handleHealthDevices(request, env) {
  if (!isReadAuthorized(request, env)) {
    return errorResponse(401, 'unauthorized');
  }
  const nowMs = Date.now();
  const report = await latestReport(env);
  const devices = (await knownDevices(env)).map((row) => ({
    device: row.device,
    last_heartbeat_ms: row.last_heartbeat_ms,
    last_ingest_ms: row.last_ingest_ms,
    silent: isSilent(row.last_heartbeat_ms, nowMs),
    coverage: report && report.devices && report.devices[row.device] ?
        report.devices[row.device].coverage : null,
  }));
  return jsonResponse({
    now_ms: nowMs,
    silent_threshold_ms: SILENT_THRESHOLD_MS,
    devices,
    silent_devices: devices.filter((d) => d.silent).map((d) => d.device),
  });
}


/**
 * GET /status?device=... (that device's write token): the app-facing
 * status view. Returns only the caller's own last ingest/heartbeat,
 * its coverage for the most recent reported days, the names of
 * silent devices (dead-man switch, section 14-2), and whether the
 * server-side calendar writer is configured. No records, titles, or
 * other devices' data — a leaked device token reveals nothing here
 * beyond what its owner already knows.
 * @param {!Request} request
 * @param {!Object} env
 * @param {!URL} url
 * @return {!Promise<!Response>}
 */
async function handleStatus(request, env, url) {
  const device = url.searchParams.get('device');
  if (!device) return errorResponse(400, 'device is required');
  if (!isDeviceAuthorized(request, env, device)) {
    return errorResponse(401, 'unauthorized');
  }
  const nowMs = Date.now();
  const devices = await knownDevices(env);
  const own = devices.find((row) => row.device === device) ||
      {device, last_heartbeat_ms: null, last_ingest_ms: null};
  const {results: reportRows} = await env.DB.prepare(
      'SELECT date, report FROM daily_reports ORDER BY date DESC LIMIT 7')
      .all();
  const coverageDays = [];
  for (const row of reportRows) {
    let coverage = null;
    try {
      const parsed = JSON.parse(row.report);
      const entry = parsed.devices && parsed.devices[device];
      if (entry && entry.coverage) coverage = entry.coverage;
    } catch {
      coverage = null;
    }
    coverageDays.push({
      date: row.date,
      coverage: coverage ? coverage.coverage : null,
      recorded_span_ms: coverage ? coverage.recorded_span_ms : null,
      active_ms: coverage ? coverage.active_ms : null,
      unknown_gap_ms: coverage ? coverage.unknown_gap_ms : null,
    });
  }
  const config = calendarConfig(env);
  return jsonResponse({
    now_ms: nowMs,
    device,
    last_heartbeat_ms: own.last_heartbeat_ms,
    last_ingest_ms: own.last_ingest_ms,
    silent: isSilent(own.last_heartbeat_ms, nowMs),
    silent_devices: devices
        .filter((row) => isSilent(row.last_heartbeat_ms, nowMs))
        .map((row) => row.device),
    coverage_days: coverageDays,
    calendar: {enabled: config.enabled, reason: config.reason},
  });
}

/**
 * Converts a records row to API shape (booleans, parsed meta, ISO).
 * @param {!Object} row
 * @return {!Object}
 */
function recordRowToApi(row) {
  let meta = {};
  try {
    meta = row.meta ? JSON.parse(row.meta) : {};
  } catch {
    meta = {};
  }
  return {
    ...row,
    input_active: row.input_active === null ?
        null : Boolean(row.input_active),
    passive: Boolean(row.passive),
    meta,
    start: new Date(row.start_ms).toISOString(),
    end: new Date(row.end_ms).toISOString(),
  };
}

/**
 * GET /records?device&from&to&limit (read token), for the owner.
 * from/to accept ISO strings, epoch ms, or YYYY-MM-DD (JST midnight).
 * @param {!Request} request
 * @param {!Object} env
 * @param {!URL} url
 * @return {!Promise<!Response>}
 */
async function handleGetRecords(request, env, url) {
  if (!isReadAuthorized(request, env)) {
    return errorResponse(401, 'unauthorized');
  }
  const device = url.searchParams.get('device');
  const fromMs = parseTimeMs(url.searchParams.get('from'));
  const toMs = parseTimeMs(url.searchParams.get('to'));
  if (!device) return errorResponse(400, 'device is required');
  if (fromMs === null || toMs === null) {
    return errorResponse(400, 'from and to are required (ISO or epoch ms)');
  }
  if (fromMs > toMs) return errorResponse(400, 'from must be <= to');
  let limit = Number(url.searchParams.get('limit')) || 1000;
  limit = Math.min(Math.max(1, Math.floor(limit)), MAX_RECORDS_PER_QUERY);
  const {results} = await env.DB.prepare(
      `SELECT * FROM records INDEXED BY idx_records_device_end
       WHERE device = ? AND end_ms > ? AND start_ms < ?
       ORDER BY start_ms ASC LIMIT ?`)
      .bind(device, fromMs, toMs, limit).all();
  return jsonResponse({
    device,
    from_ms: fromMs,
    to_ms: toMs,
    count: results.length,
    records: results.map(recordRowToApi),
  });
}

/**
 * Fetches raw records overlapping a window, as block-algorithm input.
 * @param {!Object} env
 * @param {string} device
 * @param {number} startMs
 * @param {number} endMs
 * @return {!Promise<!Array<!Object>>}
 */
async function fetchRecords(env, device, startMs, endMs) {
  // Only columns blocks.js reads; no ORDER BY (makeBlocks sorts),
  // so D1 needs no temp B-tree for the day's thousands of rows.
  const {results} = await env.DB.prepare(
      `SELECT device, source, kind, start_ms, end_ms, app, title,
              domain, project, input_active, passive, meta,
              received_at_ms
       FROM records INDEXED BY idx_records_device_end
       WHERE device = ? AND end_ms > ? AND start_ms < ?`)
      .bind(device, startMs, endMs).all();
  return results;
}

/**
 * Device type for the block algorithm: phone sessions end at
 * screen-off (no AFK trim); everything else is PC. Independent
 * of persona mode: disabling persona (2026-12-21) must not change
 * phone detection, or smartphone blocks silently get PC treatment
 * (AFK trim, no single-line, no >=3min phone threshold).
 * @param {string} device
 * @return {string} 'phone' or 'pc'
 */
export function deviceTypeFor(device) {
  return /android|phone|pixel|iphone/i.test(device) ? 'phone' : 'pc';
}


const PERSONA_LISTS = ['observed', 'appropriate', 'decrease'];
const PERSONA_MAX_PER_LIST = 50;
const PERSONA_MAX_NAME_CHARS = 80;

/**
 * Validates and normalizes a persona config (the owner's own lists
 * of apps to observe individually, increase, or decrease; see
 * blocks.js persona mode). Names are trimmed, de-duplicated
 * case-insensitively within a list, and must not appear in two
 * lists at once — the editor moves an app between lists, so a
 * duplicate across lists is a client bug, rejected rather than
 * silently resolved by tag priority.
 * @param {*} raw Candidate config (object, or JSON string from env).
 * @param {!Object=} base Fallback for fields the candidate omits
 *     (genericLabel / genericGapMs / enabled), so a quick change of
 *     the lists alone keeps the rest of the current setting.
 * @return {{persona: ?Object, error: ?string}}
 */
export function sanitizePersonaConfig(raw, base = null) {
  let value = raw;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return {persona: null, error: 'persona config is not valid JSON'};
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {persona: null, error: 'persona config must be an object'};
  }
  const fallback = base || {};
  // Legacy alias: increase (増やす) is now appropriate (適切).
  if (value.appropriate === undefined && value.increase !== undefined) {
    value = {...value, appropriate: value.increase};
  }
  if (value.enabled !== undefined && typeof value.enabled !== 'boolean') {
    return {persona: null, error: 'enabled must be a boolean'};
  }
  const genericLabel = value.genericLabel ?? fallback.genericLabel ??
      'スマホ利用';
  if (typeof genericLabel !== 'string' || !genericLabel.trim() ||
      genericLabel.trim().length > 40 ||
      /[\u0000-\u001f\u007f]/.test(genericLabel)) {
    return {persona: null, error: 'genericLabel must be 1-40 chars'};
  }
  const genericGapMs = value.genericGapMs ?? fallback.genericGapMs ??
      15 * 60_000;
  if (!Number.isInteger(genericGapMs) || genericGapMs < 0 ||
      genericGapMs > 3600_000) {
    return {persona: null,
      error: 'genericGapMs must be an integer in 0..3600000'};
  }
  const persona = {
    enabled: value.enabled ?? fallback.enabled ?? true,
    genericLabel: genericLabel.trim(),
    genericGapMs,
  };
  const seen = new Map(); // lowercased name -> list name
  for (const listName of PERSONA_LISTS) {
    const list = value[listName] ?? fallback[listName] ?? [];
    if (!Array.isArray(list)) {
      return {persona: null, error: listName + ' must be an array'};
    }
    if (list.length > PERSONA_MAX_PER_LIST) {
      return {persona: null, error: listName + ' has too many apps ' +
          `(max ${PERSONA_MAX_PER_LIST})`};
    }
    const cleaned = [];
    for (const entry of list) {
      if (typeof entry !== 'string') {
        return {persona: null,
          error: listName + ' entries must be strings'};
      }
      const name = entry.trim();
      if (!name || name.length > PERSONA_MAX_NAME_CHARS ||
          /[\u0000-\u001f\u007f]/.test(name)) {
        return {persona: null, error: listName + ' entries must be ' +
            `1-${PERSONA_MAX_NAME_CHARS} chars without control chars`};
      }
      const key = name.toLowerCase();
      if (seen.has(key) && seen.get(key) !== listName) {
        return {persona: null, error: `"${name}" is in both ` +
            `${seen.get(key)} and ${listName}; keep it in one list`};
      }
      if (!seen.has(key)) {
        seen.set(key, listName);
        cleaned.push(name);
      }
    }
    persona[listName] = cleaned;
  }
  // Duration thresholds (minutes) only where duration is the
  // problem: video >60, game >20, aimless generic stretch >120.
  const rawThresholds = value.thresholds ?? fallback.thresholds ?? {};
  if (!rawThresholds || typeof rawThresholds !== 'object' ||
      Array.isArray(rawThresholds)) {
    return {persona: null, error: 'thresholds must be an object'};
  }
  persona.thresholds = {};
  for (const [key, def] of [['videoMin', 60], ['gameMin', 20],
      ['genericMin', 120]]) {
    const v = rawThresholds[key] ?? def;
    if (!Number.isInteger(v) || v < 1 || v > 1440) {
      return {persona: null,
        error: `thresholds.${key} must be an integer in 1..1440`};
    }
    persona.thresholds[key] = v;
  }
  // Keep the legacy field readable for older app versions.
  persona.increase = persona.appropriate;
  return {persona, error: null};
}

/**
 * Persona mode is permanently disabled (2026-12-21): a stale
 * PERSONA_CONFIG env var still carried enabled:true after the
 * 2026-12-19 revert, so neither the env var nor a stored device
 * config can turn it back on. The single smartphone calendar is
 * the only phone view; appropriate/inappropriate sync empty.
 * @param {!Object} env
 * @param {string} device
 * @return {!Promise<{persona: ?Object, source: string,
 *     updated_at_ms: ?number}>}
 */
async function effectivePersona(env, device) {
  return {persona: defaultPersona(), source: 'disabled',
    updated_at_ms: null};
}

/**
 * Persona config shown to the editor when nothing is configured:
 * mode off, empty lists. Saving from the app turns it on.
 * @return {!Object}
 */
function defaultPersona() {
  return sanitizePersonaConfig({enabled: false}).persona;
}

/**
 * Computes blocks + coverage for one device-day from raw records.
 * @param {!Object} env
 * @param {string} device
 * @param {string} date
 * @return {!Promise<{blocks: !Array<!Object>, coverage: !Object,
 *     records: !Array<!Object>}>}
 */
async function computeDay(env, device, date) {
  const {startMs, endMs} = jstDayWindow(date);
  const records = await fetchRecords(env, device, startMs, endMs);
  const nowMs = Date.now();
  const {blocks, coverage} = makeBlocks(records, {
    deviceType: deviceTypeFor(device),
    windowStartMs: startMs,
    windowEndMs: Math.min(endMs, nowMs),
    nowMs,
    // Persona reverted 2026-12-19: never passed to blocking.
    ...(env.LAUNCHER_PACKAGES ? {
      launcherPackages: env.LAUNCHER_PACKAGES.split(',')
          .map((s) => s.trim()).filter(Boolean),
    } : {}),
  });
  return {blocks, coverage, records};
}


/**
 * Today's afternoon focus for one device: the focus apps are the
 * persona increase + observed lists (with an empty increase list,
 * just the observed apps), and the total is their active time from
 * 12:00 JST today until now, computed server-side from today's
 * stored blocks so the app only displays it. A block straddling noon
 * contributes its active time in proportion to the part after noon.
 * Stored blocks only: no day recomputation (D1 rows_read budget).
 * @param {!Object} env
 * @param {string} device
 * @param {!Object} persona Effective persona config.
 * @param {number} nowMs
 * @return {!Promise<!Object>}
 */
export async function afternoonFocus(env, device, persona, nowMs) {
  const date = jstDateString(nowMs);
  const {startMs} = jstDayWindow(date);
  const windowStartMs = startMs + 12 * 3600_000; // 12:00 JST
  const apps = [...(persona.appropriate || persona.increase || []), ...(persona.observed || [])];
  const focus = {
    date,
    window_start_ms: windowStartMs,
    window_end_ms: nowMs,
    apps,
    total_ms: 0,
    by_app: [],
  };
  if (apps.length === 0 || nowMs <= windowStartMs) return focus;
  // Persona display was reverted 2026-12-19; never recompute the day
  // (a full records scan) just for this. Aggregate stored blocks only.
  const {results: stored} = await env.DB.prepare(
      'SELECT block FROM blocks WHERE device = ? AND date = ?')
      .bind(device, date).all();
  const blocks = stored.map((row) => JSON.parse(row.block));
  const byApp = new Map();
  for (const block of blocks) {
    const names = [block.app, ...(block.apps || [])].filter(Boolean);
    if (!apps.some((a) => names.some((n) =>
      n.toLowerCase().includes(String(a).toLowerCase())))) {
      continue;
    }
    const overlapMs = Math.min(block.end_ms, nowMs) -
        Math.max(block.start_ms, windowStartMs);
    if (overlapMs <= 0) continue;
    const spanMs = block.end_ms - block.start_ms;
    const activeMs = spanMs > 0 ?
        Math.round((block.active_ms || 0) * overlapMs / spanMs) :
        (block.active_ms || 0);
    if (activeMs <= 0) continue;
    focus.total_ms += activeMs;
    byApp.set(block.app, (byApp.get(block.app) || 0) + activeMs);
  }
  focus.by_app = [...byApp.entries()]
      .map(([app, ms]) => ({app, ms}))
      .sort((a, b) => b.ms - a.ms);
  return focus;
}

/**
 * Persona response shared by GET and PUT /persona: the config in
 * force, where it came from, and today's afternoon focus.
 * @param {!Object} env
 * @param {string} device
 * @param {!Object} effective Result of effectivePersona, or the
 *     just-saved config in the same shape.
 * @return {!Promise<!Response>}
 */
async function personaResponse(env, device, effective) {
  const persona = effective.persona || defaultPersona();
  return jsonResponse({
    device,
    persona,
    source: effective.source,
    updated_at_ms: effective.updated_at_ms,
    afternoon_focus: await afternoonFocus(
        env, device, persona, Date.now()),
  });
}

/**
 * GET /persona?device=... (that device's write token only): the
 * persona lists in force for the device — its own stored config, or
 * the PERSONA_CONFIG env fallback — plus today's afternoon focus.
 * The read token and other devices' tokens are rejected, so the app
 * can only ever see and change its own lists.
 * @param {!Request} request
 * @param {!Object} env
 * @param {!URL} url
 * @return {!Promise<!Response>}
 */
async function handleGetPersona(request, env, url) {
  const device = url.searchParams.get('device');
  if (!device) return errorResponse(400, 'device is required');
  if (!isDeviceAuthorized(request, env, device)) {
    return errorResponse(401, 'unauthorized');
  }
  return personaResponse(env, device, await effectivePersona(env, device));
}

/**
 * PUT /persona?device=... (that device's write token only): replaces
 * the device's persona lists, effective from the next block
 * computation — the phone quick-change, no redeploy or env edit.
 * Body is the config object ({enabled, observed, increase, decrease,
 * genericLabel?, genericGapMs?}) or {persona: {...}}; omitted fields
 * keep their current effective values. The table is created if
 * absent so a deployment that has not applied the migration yet
 * still accepts the first save.
 * @param {!Request} request
 * @param {!Object} env
 * @param {!URL} url
 * @return {!Promise<!Response>}
 */
async function handlePutPersona(request, env, url) {
  const device = url.searchParams.get('device');
  if (!device) return errorResponse(400, 'device is required');
  if (!isDeviceAuthorized(request, env, device)) {
    return errorResponse(401, 'unauthorized');
  }
  const body = await readJsonObject(request);
  if (!body) return errorResponse(400, 'body must be a JSON object');
  const candidate = (body.persona && typeof body.persona === 'object') ?
      body.persona : body;
  const current = await effectivePersona(env, device);
  const {persona, error} = sanitizePersonaConfig(
      candidate, current.persona || defaultPersona());
  if (error) return errorResponse(400, error);
  persona.enabled = false;
  const nowMs = Date.now();
  const configJson = JSON.stringify(persona);
  if (current.source === 'device' &&
      JSON.stringify(current.persona) === configJson) {
    return personaResponse(env, device, current);
  }
  const insertPersona = () => env.DB.prepare(
      `INSERT INTO persona_configs (device, config, updated_at_ms)
       VALUES (?, ?, ?)
       ON CONFLICT(device) DO UPDATE SET
         config = excluded.config,
         updated_at_ms = excluded.updated_at_ms`)
      .bind(device, configJson, nowMs).run();
  try {
    await insertPersona();
  } catch {
    // Table absent (migration not applied): create once, retry.
    await env.DB.prepare(
        `CREATE TABLE IF NOT EXISTS persona_configs (
           device TEXT PRIMARY KEY,
           config TEXT NOT NULL,
           updated_at_ms INTEGER NOT NULL
         )`).run();
    await insertPersona();
  }
  return personaResponse(env, device,
      {persona, source: 'device', updated_at_ms: nowMs});
}

/**
 * GET /blocks?device&date (read token): stored blocks when the cron
 * has computed them (coverage from the stored report, no rescan),
 * otherwise computed on demand from records.
 * @param {!Request} request
 * @param {!Object} env
 * @param {!URL} url
 * @return {!Promise<!Response>}
 */
async function handleGetBlocks(request, env, url) {
  if (!isReadAuthorized(request, env)) {
    return errorResponse(401, 'unauthorized');
  }
  const device = url.searchParams.get('device');
  const date = url.searchParams.get('date');
  if (!device) return errorResponse(400, 'device is required');
  if (!isValidDateString(date)) {
    return errorResponse(400, 'date must be YYYY-MM-DD');
  }
  const {results: stored} = await env.DB.prepare(
      'SELECT block, calendar_event_id, written FROM blocks ' +
      'WHERE device = ? AND date = ?')
      .bind(device, date).all();
  if (stored.length > 0) {
    // Stored blocks: coverage comes from the stored daily report, so
    // serving them never rescans the day's records (rows_read).
    let coverage = null;
    const reportRow = await env.DB.prepare(
        'SELECT report FROM daily_reports WHERE date = ?')
        .bind(date).first();
    if (reportRow) {
      try {
        coverage = JSON.parse(reportRow.report)
            .devices?.[device]?.coverage ?? null;
      } catch { coverage = null; }
    }
    if (coverage === null) {
      coverage = (await computeDay(env, device, date)).coverage;
    }
    const blocks = stored.map((row) => ({
      ...JSON.parse(row.block),
      calendar_event_id: row.calendar_event_id,
      written: Boolean(row.written),
    })).sort((a, b) => a.start_ms - b.start_ms);
    return jsonResponse({
      device, date, source: 'stored', blocks, coverage,
    });
  }
  const computed = await computeDay(env, device, date);
  return jsonResponse({
    device, date, source: 'computed', blocks: computed.blocks,
    coverage: computed.coverage,
  });
}

/**
 * GET /report/latest (read token).
 * @param {!Request} request
 * @param {!Object} env
 * @return {!Promise<!Response>}
 */
async function handleLatestReport(request, env) {
  if (!isReadAuthorized(request, env)) {
    return errorResponse(401, 'unauthorized');
  }
  return jsonResponse({report: await latestReport(env)});
}

/**
 * POST /run — manual trigger of the nightly job (blocking + diff
 * calendar write), so the pipeline can be verified on demand
 * instead of waiting for the 00:00 / 12:00 JST cron. Read-token auth.
 * One day per invocation (Workers free-tier 50-subrequest limit:
 * two days of calendar inserts in one call exceed it). Without
 * parameters it runs yesterday (JST); ?date=YYYY-MM-DD runs that
 * day, e.g. today-so-far. Idempotent: unchanged blocks write
 * nothing, so re-running converges.
 * @param {!Request} request
 * @param {!Object} env
 * @param {!URL} url
 * @return {!Promise<!Response>}
 */
async function handleRun(request, env, url) {
  if (!isReadAuthorized(request, env)) {
    return errorResponse(401, 'unauthorized');
  }
  const nowMs = Date.now();
  const dateParam = url.searchParams.get('date');
  let dates;
  if (dateParam !== null) {
    if (!isValidDateString(dateParam)) {
      return errorResponse(400, 'date must be YYYY-MM-DD');
    }
    dates = [dateParam];
  } else {
    dates = [jstDateString(nowMs - 24 * 3600_000)];
  }
  const runs = [];
  for (const date of dates) {
    const report = await runNightly(env, nowMs, {date});
    const calendars = {};
    for (const [device, d] of Object.entries(report.devices)) {
      const cal = d.calendar || {};
      const key = cal.calendar_id || '(none)';
      const agg = calendars[key] = calendars[key] || {
        calendar_id: cal.calendar_id || null,
        inserted: 0, kept: 0, deleted: 0,
        remaining_inserts: 0, remaining_deletes: 0, devices: {},
      };
      agg.inserted += cal.inserted || 0;
      agg.kept += cal.kept || 0;
      agg.deleted += cal.deleted || 0;
      agg.remaining_inserts += cal.remaining_inserts || 0;
      agg.remaining_deletes += cal.remaining_deletes || 0;
      agg.devices[device] = {
        block_count: d.block_count,
        inserted: cal.inserted || 0,
        kept: cal.kept || 0,
        deleted: cal.deleted || 0,
        ...(cal.views ? {views: cal.views} : {}),
        ...(cal.error ? {error: cal.error} : {}),
        ...(cal.reason ? {reason: cal.reason} : {}),
      };
    }
    runs.push({date, calendars, silent_devices: report.silent_devices});
  }
  return jsonResponse({ok: true, runs});
}

/**
 * Stores computed blocks for a device-day, preserving calendar write
 * state for unchanged blocks and dropping rows that no longer exist
 * in the recomputation.
 * @param {!Object} env
 * @param {string} device
 * @param {string} date
 * @param {!Array<!Object>} blocks
 * @param {number} nowMs
 * @return {!Promise<!Object>} {unchangedAll, allWritten, existingByKey}
 *     so a converged day can skip the calendar list entirely.
 */
async function storeBlocks(env, device, date, blocks, nowMs) {
  const {results: existing} = await env.DB.prepare(
      'SELECT block_key, block, calendar_event_id, written FROM blocks ' +
      'WHERE device = ? AND date = ?').bind(device, date).all();
  const existingByKey = new Map(existing.map((r) => [r.block_key, r]));
  const desiredKeys = new Set();
  const statements = [];
  for (const block of blocks) {
    const key = blockKey(device, date, block);
    desiredKeys.add(key);
    const blockJson = JSON.stringify(block);
    const prev = existingByKey.get(key);
    const unchanged = prev && prev.block === blockJson;
    if (unchanged) continue; // zero writes on converged re-runs
    statements.push(env.DB.prepare(
        `INSERT INTO blocks
           (device, date, block_key, block, calendar_event_id, written,
            updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(device, date, block_key) DO UPDATE SET
           block = excluded.block,
           calendar_event_id = excluded.calendar_event_id,
           written = excluded.written,
           updated_at_ms = excluded.updated_at_ms`)
        .bind(device, date, key, blockJson,
            unchanged ? prev.calendar_event_id : null,
            unchanged ? prev.written : 0, nowMs));
  }
  for (const row of existing) {
    if (!desiredKeys.has(row.block_key)) {
      statements.push(env.DB.prepare(
          'DELETE FROM blocks WHERE device = ? AND date = ? ' +
          'AND block_key = ?').bind(device, date, row.block_key));
    }
  }
  if (statements.length > 0) await env.DB.batch(statements);
  return {
    unchangedAll: statements.length === 0,
    allWritten: blocks.length > 0 && blocks.every((block) => {
      const prev = existingByKey.get(blockKey(device, date, block));
      return prev && prev.written && prev.calendar_event_id;
    }),
    existingByKey,
  };
}

/**
 * Records calendar sync results (event ids, written flags) in blocks.
 * @param {!Object} env
 * @param {string} device
 * @param {string} date
 * @param {!Object} sync Result of syncBlocksToCalendar.
 * @return {!Promise<void>}
 */
async function recordCalendarSync(env, device, date, sync,
    existingByKey = null) {
  const byKey = existingByKey || new Map((await env.DB.prepare(
      'SELECT block_key, calendar_event_id, written FROM blocks ' +
      'WHERE device = ? AND date = ?').bind(device, date).all())
      .results.map((r) => [r.block_key, r]));
  const statements = [];
  for (const {block_key, event_id} of [...sync.inserted, ...sync.kept]) {
    const prev = byKey.get(block_key);
    if (prev && prev.calendar_event_id === event_id && prev.written) {
      continue;
    }
    statements.push(env.DB.prepare(
        'UPDATE blocks SET calendar_event_id = ?, written = 1 ' +
        'WHERE device = ? AND date = ? AND block_key = ?')
        .bind(event_id, device, date, block_key));
  }
  if (statements.length > 0) await env.DB.batch(statements);
}

/**
 * Calendar reflection job: compute one JST day's blocks per device,
 * store them, write calendars when configured within the shared
 * insert budget, and store the coverage + silent-device report.
 * Exported for tests; the scheduled handler gates it to the
 * 00:00-00:45 (yesterday) and 12:00-12:45 (today) JST windows.
 * @param {!Object} env
 * @param {number} nowMs
 * @param {!Object=} options {fetchFn, date} — date overrides the
 *     target day (tests / manual backfill).
 * @return {!Promise<!Object>} The stored report.
 */
export async function runNightly(env, nowMs, options = {}) {
  const date = options.date || jstDateString(nowMs - 24 * 3600_000);
  const devices = await knownDevices(env);
  const config = calendarConfig(env);
  let accessToken = null;
  let calendarError = null;
  if (config.enabled) {
    try {
      accessToken = await getAccessToken(env, options.fetchFn || fetch);
    } catch (e) {
      calendarError = e.message;
    }
  }
  let insertBudget = MAX_INSERTS_PER_RUN;
  const reportDevices = {};
  const computedByDevice = {};
  for (const row of devices) {
    computedByDevice[row.device] =
        await computeDay(env, row.device, date);
  }
  linkRelatedBlocks(Object.fromEntries(Object.entries(computedByDevice)
      .map(([d, c]) => [d, c.blocks])));
  for (const row of devices) {
    const {blocks, coverage} = computedByDevice[row.device];
    const stored = await storeBlocks(env, row.device, date, blocks, nowMs);
    let calendar = {enabled: false, reason: config.reason};
    if (config.enabled && accessToken) {
      try {
        // 4-calendar paradigm: phone devices write スマホ利用
        // (long bars) + 適切な利用 + 不適切な利用 views; PC and
        // persona-off devices write their single calendar as
        // before. Views without a configured calendar id are
        // skipped (reported), never written to a wrong calendar.
        // Reverted 2026-12-19: single smartphone timeline + PC.
        // Appropriate/inappropriate views sync empty once, which
        // deletes only system-marked events there (calendars kept).
        // Persona views were emptied and hidden 2026-12-21; syncing
        // them empty every run only bought two calendar lists.
        const views = [[null, blocks]];
        calendar = {enabled: true, reason: null, views: {},
          inserted: 0, kept: 0, deleted: 0,
          remaining_inserts: 0, remaining_deletes: 0};
        for (const [view, viewBlocks] of views) {
          // Converged split run: blocks unchanged and every block
          // already written, so listing the calendar can only
          // re-confirm kept events. Skip the list; any block change
          // (or unwritten block) takes the full sync path again.
          const sync = (stored.unchangedAll &&
              (stored.allWritten ||
               (blocks.length === 0 &&
                computedByDevice[row.device].records.length === 0))) ? {
            enabled: true, reason: null,
            calendar_id: resolveCalendarId(env, row.device, view), inserted: [],
            kept: blocks.map((block) => ({
              block_key: blockKey(row.device, date, block),
              event_id: stored.existingByKey.get(
                  blockKey(row.device, date, block)).calendar_event_id,
            })),
            deleted: [], remaining_inserts: 0, remaining_deletes: 0,
          } : await syncBlocksToCalendar(
              env, row.device, date, viewBlocks, {
                fetchFn: options.fetchFn,
                accessToken,
                maxInserts: insertBudget,
                view,
                singleLine: deviceTypeFor(row.device) === 'phone',
              });
          insertBudget -= sync.inserted.length;
          if (!view) {
            await recordCalendarSync(env, row.device, date, sync,
                stored.existingByKey);
            calendar.calendar_id = sync.calendar_id;
          }
          if (!view) calendar.views.main = {
            calendar_id: sync.calendar_id,
            block_count: viewBlocks.length,
            inserted: sync.inserted.length,
            kept: sync.kept.length,
            deleted: sync.deleted.length,
            remaining_inserts: sync.remaining_inserts,
            remaining_deletes: sync.remaining_deletes,
            ...(sync.reason ? {reason: sync.reason} : {}),
          };
          calendar.inserted += sync.inserted.length;
          calendar.kept += sync.kept.length;
          calendar.deleted += sync.deleted.length;
          calendar.remaining_inserts += sync.remaining_inserts;
          calendar.remaining_deletes += sync.remaining_deletes;
        }
      } catch (e) {
        calendar = {enabled: true, error: e.message};
      }
    } else if (config.enabled && calendarError) {
      calendar = {enabled: true, error: calendarError};
    }
    reportDevices[row.device] = {
      block_count: blocks.length,
      coverage: {
        coverage: coverage.coverage,
        recorded_span_ms: coverage.recorded_span_ms,
        active_ms: coverage.active_ms,
        awake_estimate_ms: coverage.awake_estimate_ms,
        unknown_gap_ms: coverage.unknown_gap_ms,
        known_gap_ms: coverage.known_gap_ms,
      },
      silent: isSilent(row.last_heartbeat_ms, nowMs),
      last_heartbeat_ms: row.last_heartbeat_ms,
      last_ingest_ms: row.last_ingest_ms,
      calendar,
    };
  }
  // Retention: raw event records are the bulkiest layer and only
  // needed while judgement may still change; prune after 180 days.
  // Interval records, blocks and reports are kept (small, and the
  // calendar history). Env RAW_EVENT_RETENTION_DAYS overrides.
  const retentionDays = Number(env.RAW_EVENT_RETENTION_DAYS) || 180;
  const cutoffMs = nowMs - retentionDays * 24 * 3600_000;
  const expired = await env.DB.prepare(
      `SELECT 1 AS x FROM records
       WHERE kind = 'event' AND start_ms < ? LIMIT 1`)
      .bind(cutoffMs).first();
  if (expired) {
    await env.DB.prepare(
        `DELETE FROM records WHERE kind = 'event' AND start_ms < ?`)
        .bind(cutoffMs).run();
  }
  const report = {
    date,
    generated_at_ms: nowMs,
    devices: reportDevices,
    silent_devices: Object.entries(reportDevices)
        .filter(([, d]) => d.silent).map(([device]) => device),
  };
  // Skip the report write when only the timestamp would change
  // (cron split runs + manual re-runs converge to the same report).
  const prevReport = await env.DB.prepare(
      'SELECT report FROM daily_reports WHERE date = ?')
      .bind(date).first();
  let reportUnchanged = false;
  if (prevReport) {
    try {
      const prev = JSON.parse(prevReport.report);
      delete prev.generated_at_ms;
      const next = {...report};
      delete next.generated_at_ms;
      reportUnchanged = JSON.stringify(prev) === JSON.stringify(next);
    } catch { reportUnchanged = false; }
  }
  if (!reportUnchanged) {
    await env.DB.prepare(
        `INSERT INTO daily_reports (date, report, created_at_ms)
         VALUES (?, ?, ?)
         ON CONFLICT(date) DO UPDATE SET
           report = excluded.report,
           created_at_ms = excluded.created_at_ms`)
        .bind(date, JSON.stringify(report), nowMs).run();
  }
  return report;
}

export default {
  /**
   * Routes requests.
   * @param {!Request} request
   * @param {!Object} env
   * @return {!Promise<!Response>}
   */
  async fetch(request, env) {
    if (!env.DB) return errorResponse(500, 'DB binding is not configured');
    const url = new URL(request.url);
    try {
      if (request.method === 'GET' && url.pathname === '/') {
        return jsonResponse({service: 'activity-logging', ok: true});
      }
      if (request.method === 'POST' && url.pathname === '/ingest') {
        return await handleIngest(request, env);
      }
      if (request.method === 'POST' && url.pathname === '/heartbeat') {
        return await handleHeartbeat(request, env);
      }
      if (request.method === 'GET' && url.pathname === '/health/devices') {
        return await handleHealthDevices(request, env);
      }
      if (request.method === 'GET' && url.pathname === '/records') {
        return await handleGetRecords(request, env, url);
      }
      if (request.method === 'GET' && url.pathname === '/blocks') {
        return await handleGetBlocks(request, env, url);
      }
      if (request.method === 'GET' && url.pathname === '/status') {
        return await handleStatus(request, env, url);
      }
      if (request.method === 'GET' && url.pathname === '/report/latest') {
        return await handleLatestReport(request, env);
      }
      if (request.method === 'POST' && url.pathname === '/run') {
        return await handleRun(request, env, url);
      }
      return errorResponse(404, 'not found');
    } catch (e) {
      return errorResponse(500, 'internal error: ' +
          (e && e.message ? e.message : String(e)));
    }
  },

  /**
   * Cron entry. wrangler.toml fires at 00:00/00:15/00:30/00:45 and
   * 12:00/12:15/12:30/12:45 JST (15:00-15:45 and 03:00-03:45 UTC).
   * The midnight window finalizes yesterday; the noon window
   * reflects the current morning. The time check here is a second
   * guard so a misconfigured trigger cannot run it at other times.
   * Split runs converge: blocks are recomputed deterministically and
   * the calendar sync inserts at most 40 per run, so late ingest and
   * blocks beyond one run's budget are caught by the next split run
   * and the noon blocks are rewritten in place at midnight.
   * @param {!Object} event Scheduled event (scheduledTime epoch ms).
   * @param {!Object} env
   * @param {!Object} ctx Execution context.
   * @return {!Promise<?Object>} Report, or null when outside window.
   */
  async scheduled(event, env, ctx) {
    const nowMs = event && event.scheduledTime ?
        event.scheduledTime : Date.now();
    const jst = new Date(nowMs + JST_OFFSET_MS);
    const jstMinutes = jst.getUTCHours() * 60 + jst.getUTCMinutes();
    let date;
    if (jstMinutes <= 45) {
      date = jstDateString(nowMs - 24 * 3600_000);
    } else if (jstMinutes >= 12 * 60 && jstMinutes <= 12 * 60 + 45) {
      date = jstDateString(nowMs);
    } else {
      return null;
    }
    const report = await runNightly(env, nowMs, {date});
    if (ctx && ctx.waitUntil) ctx.waitUntil(Promise.resolve(report));
    return report;
  },
};
