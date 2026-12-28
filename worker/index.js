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
 *   POST /run             read token (?date); recompute one day now
 *   GET  /status          device write token (?device=...); own
 *                         device's last ingest/heartbeat, recent
 *                         coverage, silent-device names, and calendar
 *                         writer state. This is the app-facing status
 *                         view (2026-12-18 decision: calendar writing
 *                         is server-only, the app shows server status
 *                         instead of writing events itself). Scoped to
 *                         the caller's device so no broad read token
 *                         ever ships in an app (section 9).
 *   POST /calendar        a phone's write token; the owner's Google
 *                         Calendar events for the diary, read now and
 *                         never stored. Phones only: they hold the
 *                         owner's calendars anyway.
 *   POST /doc/connect, GET /doc/callback, POST /doc/token
 *                         a phone's way into the one Google Doc its
 *                         owner picks (see doc.js). Nothing is stored.
 * Cron (wrangler.toml): twice daily from 00:00 and 12:00 JST, with
 * split runs every 15 minutes through :45. The 00:00 window finalizes
 * yesterday; the 12:00 window reflects the current morning, and its
 * last two runs go to a recent day with late records, if any. In every
 * other hour one run at :20 brings today up to date when records have
 * arrived since the last one. Each run
 * computes blocks per device, stores them, writes the calendar when
 * configured (all devices share one write budget), and stores the
 * coverage + silent-device report. Re-runs are idempotent, so the
 * noon reflection is rewritten in place as the day completes.
 *
 * Secrets (wrangler secret put, never in code):
 *   DEVICE_TOKENS  JSON map device -> write token, e.g.
 *                  {"win-home":"...","android":"..."}
 *   ADDED_DEVICE_TOKENS  optional, same form: more tokens, for a PC set
 *                  up again. A secret cannot be read back, so changing
 *                  DEVICE_TOKENS means having every device's token.
 *   WRITE_TOKEN    legacy single write token, mapped to device
 *                  "android" (ScreenTime Bridge compatibility)
 *   READ_TOKEN     read-only token for Mu
 *   EXCLUDE_PATTERNS  optional JSON array of substrings; records whose
 *                  title or domain contains one keep only their time span
 *   GITHUB_TOKEN   optional read-only token; with it, Claude Code work
 *                  in the cloud is read from the commits it pushed
 *                  (see github.js)
 *   GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET / GOOGLE_REFRESH_TOKEN /
 *   CALENDAR_IDS / DEVICE_GROUPS — optional calendar writer config
 *                  (see calendar.js and README.md). Absent = disabled.
 *
 * Token separation (section 9): a device token can only write that
 * device's data and can never read history; the read token cannot
 * write. A phone's token can also read the owner's calendars.
 */

import {DocError, connectUrl, docToken, finishConnect,
  returnPage} from './doc.js';
import {isTrivialTitle, linkRelatedBlocks, makeBlocks} from './blocks.js';
import {
  calendarConfig, getAccessToken, readCalendar, resolveCalendarId,
  syncBlocksToCalendar, blockKey,
  MAX_INSERTS_PER_RUN, MAX_MUTATIONS_PER_RUN,
} from './calendar.js';
import {
  CLOUD_DEVICE, LOOK_BACK_MS, pushedCommits, recordsFromCommits,
} from './github.js';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_RECORDS_PER_INGEST = 2000;
const MAX_RECORDS_PER_QUERY = 5000;
/** Within the free tier's 50 subrequests. */
const MAX_CALENDARS_PER_READ = 40;
const MAX_CALENDAR_RANGE_MS = 48 * 3600_000;
const SILENT_THRESHOLD_MS = 26 * 3600_000;
const JST_OFFSET_MS = 9 * 3600_000;
const TOUCH_COARSEN_MS = 5 * 60_000;
/** How far back raw events are read to know the state a day opens in. */
const STATE_LOOKBACK_MS = 12 * 3600_000;

/** Sources whose title the owner can correct later; a re-send replaces it. */
const EDITABLE_TITLE_SOURCES = new Set(['muse-annotation', 'place', 'note']);
/** Days re-checked for records that arrived after their day was written. */
const CATCH_UP_DAYS = 7;
/** Workers free tier: external fetches per invocation (section 6). */
const SUBREQUEST_LIMIT = 50;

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
 * Parses DEVICE_TOKENS, ADDED_DEVICE_TOKENS and WRITE_TOKEN into a map of
 * device -> array of accepted write tokens.
 * @param {!Object} env
 * @return {!Map<string, !Array<string>>}
 */
export function deviceTokenMap(env) {
  const map = new Map();
  for (const secret of [env.DEVICE_TOKENS, env.ADDED_DEVICE_TOKENS]) {
    if (!secret) continue;
    try {
      const parsed = JSON.parse(secret);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [device, token] of Object.entries(parsed)) {
          if (typeof token === 'string' && token.length > 0) {
            map.set(device, [...(map.get(device) || []), token]);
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
 * @return {?Array<string>} Lowercased non-empty patterns, or null when
 *     the setting is present but unreadable. Callers must then refuse
 *     to store anything: treating a typo as "no exclusions" would save
 *     exactly the titles the owner asked not to keep.
 */
function excludePatterns(env) {
  if (!env.EXCLUDE_PATTERNS) return [];
  try {
    const parsed = JSON.parse(env.EXCLUDE_PATTERNS);
    if (!Array.isArray(parsed)) return null;
    return parsed
        .filter((p) => typeof p === 'string' && p.trim().length > 0)
        .map((p) => p.trim().toLowerCase());
  } catch {
    return null;
  }
}

/**
 * Reduces an excluded record to its time span, so coverage can tell
 * "chose not to keep" from "was not recorded". The key is rebuilt
 * because collectors put the domain or app name in it.
 * @param {!Object} record Normalized record.
 * @return {!Object}
 */
function redactExcluded(record) {
  return {
    ...record,
    app: 'excluded', title: null, domain: null, project: null,
    passive: 0, meta: '{}',
    idempotency_key: [record.device, record.start_ms,
      record.source || '', 'excluded'].join(':'),
  };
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

/**
 * Upserts a devices row, updating one timestamp column.
 * @param {!Object} env
 * @param {string} device
 * @param {string} column 'last_heartbeat_ms' | 'last_ingest_ms'
 * @param {number} atMs
 * @return {!Promise<void>}
 */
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
    result: inc.result || cur.result || undefined,
  };
  if (JSON.stringify(merged) === JSON.stringify(cur)) return null;
  return JSON.stringify({...stored, context: merged});
}

/**
 * POST /ingest (device write token). Body:
 * {device, sent_at, records: [...]}. Invalid records are rejected
 * individually (counted, with reasons) so one bad record cannot block
 * an agent's retry queue forever; excluded records keep only their
 * time span and are counted; duplicates are ignored by idempotency_key, except that a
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
  return ingest(env, body);
}

/**
 * Stores a batch whose sender is already known to be allowed.
 * @param {!Object} env
 * @param {!Object} body {device, sent_at, records}
 * @return {!Promise<!Response>}
 */
async function ingest(env, body) {
  if (body.records.length > MAX_RECORDS_PER_INGEST) {
    return errorResponse(400,
        `too many records (max ${MAX_RECORDS_PER_INGEST} per batch)`);
  }
  const receivedAtMs = Date.now();
  const sentAtMs = parseTimeMs(body.sent_at);
  const batchClockOffsetMs = sentAtMs === null ?
      null : receivedAtMs - sentAtMs;
  const patterns = excludePatterns(env);
  if (patterns === null) {
    // 5xx keeps the records in every collector's retry queue.
    return errorResponse(503,
        'EXCLUDE_PATTERNS is not a JSON array; nothing was stored');
  }
  let accepted = [];
  const errors = [];
  let excluded = 0;
  let invalid = 0;
  body.records.forEach((raw, index) => {
    const {record, error} = normalizeIncoming(
        raw, body.device, batchClockOffsetMs, receivedAtMs);
    if (error) {
      if (errors.length < 10) errors.push({index, error});
      invalid++;
      return;
    }
    if (isExcluded(record, patterns)) {
      excluded++;
      // A point event has no span to keep.
      if (record.end_ms > record.start_ms) {
        accepted.push(redactExcluded(record));
      }
      return;
    }
    accepted.push(record);
  });
  let inserted = 0;
  let rejected = invalid;
  if (accepted.length > 0) {
    // Title replacement needs the stored title, which SQL cannot
    // judge trivial; look the existing titles up first (chunked to
    // stay under bind-variable limits) and bind the verdict.
    const storedTitles = new Map();
    const storedMetas = new Map();
    const storedEnds = new Map();
    // Keys are unique across devices. A token may only write its own
    // device's data (section 9), so a key held by another device is
    // refused instead of updating that device's record.
    const foreignKeys = new Set();
    const keys = accepted.map((r) => r.idempotency_key);
    // Stored meta is only needed when an incoming record can merge
    // meta.context; most collectors never send it, so do not haul
    // every stored meta blob back on each whole-day re-send.
    const needsMeta = accepted.some((r) => r.meta.includes('"context"'));
    const lookupStatements = [];
    for (let i = 0; i < keys.length; i += 100) {
      const chunk = keys.slice(i, i + 100);
      lookupStatements.push(env.DB.prepare(
          `SELECT device, idempotency_key, title, ${needsMeta ? 'meta, ' : ''}` +
          `end_ms FROM records
           WHERE idempotency_key IN (${chunk.map(() => '?').join(',')})`)
          .bind(...chunk));
    }
    for (const {results} of await env.DB.batch(lookupStatements)) {
      for (const row of results) {
        if (row.device !== body.device) {
          foreignKeys.add(row.idempotency_key);
          continue;
        }
        storedTitles.set(row.idempotency_key, row.title);
        if (needsMeta) storedMetas.set(row.idempotency_key, row.meta);
        storedEnds.set(row.idempotency_key, row.end_ms);
      }
    }
    if (foreignKeys.size > 0) {
      const own = accepted.filter(
          (r) => !foreignKeys.has(r.idempotency_key));
      rejected += accepted.length - own.length;
      errors.push({error: 'idempotency_key belongs to another device',
        count: accepted.length - own.length});
      accepted = own;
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
          (EDITABLE_TITLE_SOURCES.has(r.source) ||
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
          (EDITABLE_TITLE_SOURCES.has(r.source) ||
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
           WHERE records.device = excluded.device AND (
              excluded.end_ms != records.end_ms
              OR (records.title IS NULL AND excluded.title IS NOT NULL)
              OR ? = 1 OR ? = 1)`)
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
    rejected,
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
 * POST /calendar {device, ids, from, to}: events of the owner's Google
 * calendars, for the diary. A calendar Google refuses is reported by
 * itself, so the others still arrive.
 * @param {!Request} request
 * @param {!Object} env
 * @param {function(string, !Object=): !Promise<!Response>=} fetchFn
 * @return {!Promise<!Response>}
 */
export async function handleCalendar(request, env, fetchFn = fetch) {
  const body = await readJsonObject(request);
  if (!body || typeof body.device !== 'string') {
    return errorResponse(400, 'device is required');
  }
  if (!isDeviceAuthorized(request, env, body.device)) {
    return errorResponse(401, 'unauthorized');
  }
  if (deviceTypeFor(body.device) !== 'phone') {
    return errorResponse(403, 'phones only');
  }
  const {ids, from, to} = body;
  if (!Array.isArray(ids) || ids.length > MAX_CALENDARS_PER_READ ||
      !ids.every((id) => typeof id === 'string' && id.length > 0)) {
    return errorResponse(400, 'ids must be a short list of calendar ids');
  }
  if (!Number.isInteger(from) || !Number.isInteger(to) || to <= from ||
      from < 0 || to > 4102444800000 || to - from > MAX_CALENDAR_RANGE_MS) {
    return errorResponse(400, 'from and to must be within two days');
  }
  const config = calendarConfig(env);
  if (!config.enabled) return errorResponse(503, config.reason);
  let accessToken;
  try {
    accessToken = await getAccessToken(env, fetchFn);
  } catch (e) {
    return errorResponse(502, e.message);
  }
  const unique = [...new Set(ids)];
  const read = await Promise.all(unique.map((id) =>
    readCalendar(id, from, to, accessToken, fetchFn)));
  return jsonResponse({
    calendars: unique.map((id, i) => ({id, ...read[i]})),
  });
}

/**
 * The owner's shared document, for the phone: see doc.js.
 * @param {!Request} request
 * @param {!Object} env
 * @param {!URL} url
 * @param {function(string, !Object=): !Promise<!Response>=} fetchFn
 * @return {!Promise<!Response>}
 */
export async function handleDoc(request, env, url, fetchFn = fetch) {
  if (request.method === 'GET' && url.pathname === '/doc/callback') {
    try {
      return returnPage('つながりました。',
          await finishConnect(env, url, Date.now(), fetchFn));
    } catch (e) {
      return returnPage(e instanceof DocError && e.status !== 410 ?
          e.message : 'つなげませんでした。アプリからもう一度試してください。');
    }
  }
  if (request.method !== 'POST') return errorResponse(404, 'not found');
  const body = await readJsonObject(request);
  if (!body || typeof body.device !== 'string') {
    return errorResponse(400, 'device is required');
  }
  if (!isDeviceAuthorized(request, env, body.device)) {
    return errorResponse(401, 'unauthorized');
  }
  if (deviceTypeFor(body.device) !== 'phone') {
    return errorResponse(403, 'phones only');
  }
  try {
    switch (url.pathname) {
      case '/doc/connect':
        return jsonResponse({url: await connectUrl(
            env, url.origin, body.device, body.nonce, Date.now())});
      case '/doc/token':
        return jsonResponse(
            await docToken(env, body.device, body.grant, fetchFn));
    }
  } catch (e) {
    if (e instanceof DocError) return errorResponse(e.status, e.message);
    throw e;
  }
  return errorResponse(404, 'not found');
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
  // Raw events are points, so the state a day opens in (screen off
  // since 23:10) is written before midnight. Without it the whole
  // night reads as unknown.
  const {results: before} = await env.DB.prepare(
      `SELECT device, source, kind, start_ms, end_ms, app, title,
              domain, project, input_active, passive, meta,
              received_at_ms
       FROM records INDEXED BY idx_records_device_end
       WHERE device = ? AND end_ms > ? AND end_ms <= ?
         AND kind = 'event'`)
      .bind(device, startMs - STATE_LOOKBACK_MS, startMs).all();
  return [...before, ...results];
}

/**
 * Device type for the block algorithm: phone sessions end at
 * screen-off (no AFK trim); everything else is PC.
 * @param {string} device
 * @return {string} 'phone' or 'pc'
 */
export function deviceTypeFor(device) {
  return /android|phone|pixel|iphone/i.test(device) ? 'phone' : 'pc';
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
    ...(env.LAUNCHER_PACKAGES ? {
      launcherPackages: env.LAUNCHER_PACKAGES.split(',')
          .map((s) => s.trim()).filter(Boolean),
    } : {}),
  });
  return {blocks, coverage, records};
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
        inserted: 0, updated: 0, kept: 0, deleted: 0,
        remaining_inserts: 0, remaining_updates: 0, remaining_deletes: 0,
        devices: {},
      };
      agg.inserted += cal.inserted || 0;
      agg.updated += cal.updated || 0;
      agg.kept += cal.kept || 0;
      agg.deleted += cal.deleted || 0;
      agg.remaining_inserts += cal.remaining_inserts || 0;
      agg.remaining_updates += cal.remaining_updates || 0;
      agg.remaining_deletes += cal.remaining_deletes || 0;
      agg.devices[device] = {
        block_count: d.block_count,
        inserted: cal.inserted || 0,
        updated: cal.updated || 0,
        kept: cal.kept || 0,
        deleted: cal.deleted || 0,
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
    // The row below resets the write state; callers must see that.
    existingByKey.set(key, {calendar_event_id: null, written: 0});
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
        .bind(device, date, key, blockJson, null, 0, nowMs));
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
 * @param {!Map<string, !Object>} byKey Write state per block key, from
 *     storeBlocks.
 * @return {!Promise<void>}
 */
async function recordCalendarSync(env, device, date, sync, byKey) {
  const statements = [];
  for (const {block_key, event_id} of [
    ...sync.inserted, ...sync.updated, ...sync.kept]) {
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
 * Parses a daily_reports row.
 * @param {?Object} row
 * @return {?Object}
 */
function parseReport(row) {
  if (!row) return null;
  try {
    return JSON.parse(row.report);
  } catch {
    return null;
  }
}

/**
 * Whether a device's calendar result left work for a later run.
 * @param {?Object} calendar devices[x].calendar of a report.
 * @return {boolean}
 */
function hasPendingCalendarWork(calendar) {
  return Boolean(calendar && (calendar.error ||
      calendar.remaining_inserts || calendar.remaining_updates ||
      calendar.remaining_deletes));
}

/**
 * Whether any device has sent records since the day was last written.
 * Ingest times are stored up to TOUCH_COARSEN_MS early.
 * @param {!Object} env
 * @param {string} date "YYYY-MM-DD".
 * @return {!Promise<boolean>}
 */
async function hasNewRecords(env, date) {
  const row = await env.DB.prepare(
      `SELECT (SELECT MAX(last_ingest_ms) FROM devices) AS ingest_ms,
              report, created_at_ms
       FROM (SELECT 1) LEFT JOIN daily_reports ON date = ?`)
      .bind(date).first();
  if (!row?.ingest_ms) return false;
  return row.ingest_ms + TOUCH_COARSEN_MS > (row.created_at_ms ?? 0) ||
      Object.values(parseReport(row)?.devices || {})
          .some((d) => hasPendingCalendarWork(d.calendar));
}

/**
 * Finds a finished day that needs another run: a laptop that was
 * closed at midnight sends yesterday's records the next morning, after
 * the midnight window already wrote that day. Days with late records
 * come first, then days whose calendar writes were left unfinished;
 * most recent first within each.
 * @param {!Object} env
 * @param {number} nowMs
 * @return {!Promise<?string>} "YYYY-MM-DD", or null when all settled.
 */
export async function findCatchUpDate(env, nowMs) {
  const {startMs: todayStartMs} = jstDayWindow(jstDateString(nowMs));
  const fromMs = todayStartMs - CATCH_UP_DAYS * 24 * 3600_000;
  const {results: reports} = await env.DB.prepare(
      'SELECT date, report, created_at_ms FROM daily_reports ' +
      'WHERE date >= ? AND date < ?')
      .bind(jstDateString(fromMs), jstDateString(nowMs)).all();
  const reportedAt = new Map(reports.map((r) => [r.date, r.created_at_ms]));
  const late = new Set();
  for (const {device} of await knownDevices(env)) {
    const {results} = await env.DB.prepare(
        `SELECT date((start_ms + ?) / 1000, 'unixepoch') AS date,
                MAX(received_at_ms) AS received_at_ms
         FROM records INDEXED BY idx_records_device_end
         WHERE device = ? AND end_ms > ? AND start_ms >= ?
           AND start_ms < ?
         GROUP BY 1`)
        .bind(JST_OFFSET_MS, device, fromMs, fromMs, todayStartMs).all();
    for (const row of results) {
      if (row.received_at_ms > (reportedAt.get(row.date) ?? 0)) {
        late.add(row.date);
      }
    }
  }
  if (late.size > 0) return [...late].sort().pop();
  const pending = reports.filter((row) =>
    Object.values(parseReport(row)?.devices || {})
        .some((d) => hasPendingCalendarWork(d.calendar)))
      .map((row) => row.date);
  return pending.sort().pop() ?? null;
}

/**
 * Calendar reflection job: compute one JST day's blocks per device,
 * store them, write calendars when configured within the shared
 * insert budget, and store the coverage + silent-device report.
 * Exported for tests; the scheduled handler picks the day.
 * @param {!Object} env
 * @param {number} nowMs
 * @param {!Object=} options {fetchFn, date, catchUp} — date overrides
 *     the target day (tests / manual backfill / catch-up).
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
  const prevReport = await env.DB.prepare(
      'SELECT report FROM daily_reports WHERE date = ?')
      .bind(date).first();
  const prev = parseReport(prevReport);
  let insertBudget = MAX_INSERTS_PER_RUN;
  // Shared by all devices: token exchange + one list per device come
  // out of the same per-invocation limit as the writes.
  const budget = {remaining: Math.max(0, Math.min(MAX_MUTATIONS_PER_RUN,
      SUBREQUEST_LIMIT - 2 - devices.length))};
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
        // Converged split run: blocks unchanged and every block already
        // written, so listing the calendar can only re-confirm kept
        // events. A previous run that failed or left work behind is
        // not converged even when every block is written: stale
        // events may still need deleting.
        const before = prev?.devices?.[row.device]?.calendar;
        const converged = !hasPendingCalendarWork(before) &&
            stored.unchangedAll && (stored.allWritten ||
              (blocks.length === 0 &&
               computedByDevice[row.device].records.length === 0));
        const sync = converged ? {
          calendar_id: resolveCalendarId(env, row.device), reason: null,
          inserted: [], updated: [], deleted: [], orphan_memos: [],
          kept: blocks,
          remaining_inserts: 0, remaining_updates: 0, remaining_deletes: 0,
        } : await syncBlocksToCalendar(env, row.device, date, blocks, {
          fetchFn: options.fetchFn,
          accessToken,
          maxInserts: insertBudget,
          budget,
          singleLine: deviceTypeFor(row.device) === 'phone',
        });
        insertBudget -= sync.inserted.length;
        if (!converged) {
          await recordCalendarSync(env, row.device, date, sync,
              stored.existingByKey);
        }
        calendar = {
          enabled: true,
          reason: sync.reason,
          calendar_id: sync.calendar_id,
          inserted: sync.inserted.length,
          updated: sync.updated.length,
          kept: sync.kept.length,
          deleted: sync.deleted.length,
          orphan_memos: sync.orphan_memos.length,
          remaining_inserts: sync.remaining_inserts,
          remaining_updates: sync.remaining_updates,
          remaining_deletes: sync.remaining_deletes,
        };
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
  // A catch-up run always writes it: created_at_ms is what tells the
  // next catch-up that this day's late records are dealt with.
  const comparable = (r) => JSON.stringify({...r, generated_at_ms: 0});
  if (options.catchUp || !prev ||
      comparable(prev) !== comparable(report)) {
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

/**
 * Stores the Claude Code work done in the cloud. A session that a hook
 * on the owner's computer already recorded is left to that record.
 * @param {!Object} env
 * @param {number} nowMs
 * @param {function(string, !Object=): !Promise<!Response>=} fetchFn
 * @return {!Promise<number>} How many records were new.
 */
export async function fetchCloudWork(env, nowMs, fetchFn = fetch) {
  if (!env.GITHUB_TOKEN) return 0;
  const fromMs = nowMs - LOOK_BACK_MS;
  const found = recordsFromCommits(
      await pushedCommits(env.GITHUB_TOKEN, fromMs, fetchFn));
  await touchDevice(env, CLOUD_DEVICE, 'last_heartbeat_ms', nowMs);
  if (found.length === 0) return 0;
  const {results: stored} = await env.DB.prepare(
      `SELECT device, idempotency_key, project, start_ms, end_ms
       FROM records WHERE start_ms >= ? AND app = 'Claude Code'`)
      .bind(fromMs - 24 * 3600_000).all();
  const fresh = found.filter((r) => !stored.some((s) =>
    s.device === CLOUD_DEVICE ? s.idempotency_key === r.idempotency_key :
      s.project === r.project && s.end_ms > s.start_ms &&
      s.start_ms < r.end_ms && s.end_ms > r.start_ms));
  if (fresh.length === 0) return 0;
  const response = await ingest(env, {device: CLOUD_DEVICE, records: fresh});
  if (!response.ok) throw new Error('cloud work was not stored');
  return (await response.json()).inserted;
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
      if (request.method === 'POST' && url.pathname === '/calendar') {
        return await handleCalendar(request, env);
      }
      if (url.pathname.startsWith('/doc/')) {
        return await handleDoc(request, env, url);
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
   * 12:00/12:15/12:30/12:45 JST (15:00-15:45 and 03:00-03:45 UTC),
   * and at :05 (fetch cloud work, in its own run because it needs the
   * run's subrequests) and :20 of every other hour.
   * The midnight window finalizes yesterday; the noon window
   * reflects the current morning. The time check here is a second
   * guard: any other time is an hourly run, which brings today up to
   * date and does nothing unless records arrived since the last run.
   * Split runs converge: blocks are recomputed deterministically and
   * the calendar sync works within a shared budget, so late ingest and
   * blocks beyond one run's budget are caught by the next split run
   * and the noon blocks are rewritten in place at midnight.
   * @param {!Object} event Scheduled event (scheduledTime epoch ms).
   * @param {!Object} env
   * @return {!Promise<?Object>} Report, or null when nothing is new.
   */
  async scheduled(event, env) {
    const nowMs = event && event.scheduledTime ?
        event.scheduledTime : Date.now();
    const jst = new Date(nowMs + JST_OFFSET_MS);
    const jstMinutes = jst.getUTCHours() * 60 + jst.getUTCMinutes();
    if (jst.getUTCMinutes() === 5) {
      await fetchCloudWork(env, nowMs);
      return null;
    }
    let date;
    let catchUp = false;
    if (jstMinutes <= 45) {
      date = jstDateString(nowMs - 24 * 3600_000);
    } else if (jstMinutes >= 12 * 60 && jstMinutes <= 12 * 60 + 45) {
      // The first two noon runs reflect this morning; the last two go
      // to a past day with late records, when there is one.
      const lateDate = jstMinutes >= 12 * 60 + 30 ?
          await findCatchUpDate(env, nowMs) : null;
      catchUp = lateDate !== null;
      date = lateDate ?? jstDateString(nowMs);
    } else {
      date = jstDateString(nowMs);
      if (!await hasNewRecords(env, date)) return null;
    }
    return runNightly(env, nowMs, {date, catchUp});
  },
};
