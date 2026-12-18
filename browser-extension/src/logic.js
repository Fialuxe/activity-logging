// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Pure logic for the activity-logging browser extension
 * (DESIGN.md sections 3, 5, 7, 9, 14; build step 5 in section 11).
 *
 * This module has no chrome.* calls, no network, and no storage, so it
 * is unit-tested directly with `node --test` (test/logic.test.js).
 * background.js feeds it samples of the focused window's active tab
 * and ships the records it emits.
 *
 * The interval rules deliberately mirror the Windows agent
 * (agent-windows/interval.go) so both sources produce comparable
 * records for the same device:
 *   - a record is emitted only when something changes (section 14-6:
 *     heartbeat samples must not become D1 rows);
 *   - an interval longer than 5 minutes is cut into consecutive
 *     records, bounding crash/power-loss data loss to 5 minutes (the
 *     server's heartbeat-merge step rejoins them, section 7 step 1);
 *   - a sample gap longer than MAX_GAP_MS (sleep, browser closed,
 *     service worker starved) closes the interval at the last
 *     observed sample and leaves an honest unknown blank instead of
 *     stretching the tab across the gap (section 14-1);
 *   - excluded tabs collapse to app:"excluded" with title/domain
 *     dropped and only the timing kept (section 9), so coverage stays
 *     honest without recording what was excluded;
 *   - an incognito/private window records only that it was used:
 *     app:"Incognito" with the time interval, never title, domain,
 *     or URL from inside it (the manifest uses spanning mode, so
 *     this works only when the user allows the extension in
 *     incognito; content stays private, presence becomes visible);
 *   - idle for 5 minutes is afk, trimmed retroactively to when input
 *     stopped (section 7), except that an audible tab stays a tab
 *     record with passive:true (audio playback is passive activity,
 *     section 7 step 2 / section 14-7). Locked is always afk.
 *
 * One deliberate difference from the PC agents: when no browser
 * window is focused, this source emits nothing (sample kind "none"
 * just closes the open tab interval). The PC agent already records
 * whatever app took focus; a browser-side "(none)"/afk stream would
 * double-count it. Where the extension is the only source (e.g. a
 * shared PC), unfocused time is an unknown blank, while locked /
 * idle time is still recorded as afk because chrome.idle reports
 * system-wide input, not browser input.
 */

/** Record source value (DESIGN.md section 3). */
export const SOURCE = 'browser-ext';

/** App name for normal tab records; the PC agent sees the exe name. */
export const APP_BROWSER = 'Browser';

/** App name for excluded intervals (timing only, section 9). */
export const APP_EXCLUDED = 'excluded';

/** App name for incognito-presence intervals (timing only). */
export const APP_INCOGNITO = 'Incognito';

/** Default ingest endpoint base URL (no trailing path). */
export const DEFAULT_ENDPOINT =
    'https://activity.example.workers.dev';

/** No input for this long is afk (section 7). */
export const AFK_MS = 5 * 60_000;

/** Idle below this counts as input_active (matches the PC agents). */
export const ACTIVE_MS = 60_000;

/** Intervals are cut into records at most this long (see header). */
export const SPLIT_MS = 5 * 60_000;

/**
 * Sample gap above this closes the interval at the last sample. The
 * background alarm samples every 1 minute (the MV3 alarm floor), so
 * 150s tolerates one late alarm but not sleep/browser-closed gaps.
 */
export const MAX_GAP_MS = 150_000;

/** Records per POST; the Worker accepts up to 2000 per batch. */
export const BATCH_SIZE = 500;

/**
 * Queue cap in records. At a few hundred records/day this is weeks of
 * offline backlog; chrome.storage.local (10MB quota) holds it easily.
 * Beyond the cap the oldest records are dropped and counted (the
 * count is shown on the options page, never dropped silently).
 */
export const MAX_QUEUE_RECORDS = 5000;

/** Flush the queue at least this often while the browser runs. */
export const FLUSH_INTERVAL_MS = 5 * 60_000;

/** Flush immediately once this many records are queued. */
export const FLUSH_QUEUE_THRESHOLD = 50;

/** Heartbeat period while the browser runs (dead-man switch, 14-2). */
export const HEARTBEAT_INTERVAL_MS = 15 * 60_000;

/** Titles longer than this are truncated (matches the PC agents). */
const MAX_TITLE_CHARS = 512;

/** Full URLs longer than this are dropped back to domain-only. */
const MAX_URL_CHARS = 2048;

/**
 * Extracts the domain (hostname) from a URL, or null when the URL has
 * no meaningful host: internal pages (chrome://, about:, edge://),
 * data:/blob: URLs, and unparseable values. Only http/https URLs get
 * a domain; everything else is recorded by title + scheme only.
 * @param {?string} url
 * @return {?string} Lowercase hostname, or null.
 */
export function domainOf(url) {
  if (typeof url !== 'string' || url.length === 0) return null;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }
  return parsed.hostname ? parsed.hostname.toLowerCase() : null;
}

/**
 * URL scheme without the colon ("https", "chrome", "file", ...), or
 * null for unparseable values. Stored in meta for non-http(s) tabs so
 * internal pages are recognisable without storing their URL.
 * @param {?string} url
 * @return {?string}
 */
export function schemeOf(url) {
  if (typeof url !== 'string' || url.length === 0) return null;
  try {
    return new URL(url).protocol.replace(/:$/, '') || null;
  } catch {
    return null;
  }
}

/**
 * Normalizes an exclusion list: trims, lowercases, drops empties and
 * duplicates. Matching is case-insensitive substring (section 9).
 * @param {!Array<string>} patterns
 * @return {!Array<string>}
 */
export function normalizePatterns(patterns) {
  const seen = new Set();
  const out = [];
  for (const raw of patterns || []) {
    if (typeof raw !== 'string') continue;
    const pattern = raw.trim().toLowerCase();
    if (pattern.length === 0 || seen.has(pattern)) continue;
    seen.add(pattern);
    out.push(pattern);
  }
  return out;
}

/**
 * Parses the options-page exclusion textarea (one pattern per line).
 * @param {string} text
 * @return {!Array<string>} Normalized patterns.
 */
export function parseExclusionText(text) {
  return normalizePatterns(String(text || '').split(/\r?\n/));
}

/**
 * Whether a tab matches the exclusion list. Patterns are matched
 * against title and domain, and also against the full URL when one is
 * available: with full-URL recording on, a pattern that appears only
 * in the path must still exclude the record (section 9).
 * @param {!Array<string>} patterns Normalized (lowercase) patterns.
 * @param {{title: ?string, domain: ?string, url: ?string}} tab
 * @return {boolean}
 */
export function matchesExclusion(patterns, tab) {
  if (!patterns || patterns.length === 0) return false;
  const haystacks = [tab.title, tab.domain, tab.url]
      .filter((value) => typeof value === 'string' && value.length > 0)
      .map((value) => value.toLowerCase());
  return patterns.some(
      (pattern) => haystacks.some((text) => text.includes(pattern)));
}

/**
 * Truncates a tab title to MAX_TITLE_CHARS characters.
 * @param {?string} title
 * @return {string}
 */
export function truncateTitle(title) {
  const text = typeof title === 'string' ? title : '';
  return text.length > MAX_TITLE_CHARS ?
      text.slice(0, MAX_TITLE_CHARS) : text;
}

/**
 * Retry delay after `attempt` consecutive flush failures (attempt
 * starting at 0): 1m, 2m, 4m, ... capped at 30m. Same schedule as the
 * Windows agent's sender.
 * @param {number} attempt
 * @return {number} Milliseconds.
 */
export function backoffDelayMs(attempt) {
  const clamped = Math.min(Math.max(Math.floor(attempt) || 0, 0), 5);
  return Math.min(60_000 * 2 ** clamped, 30 * 60_000);
}

/**
 * Appends records to the queue, enforcing the cap by dropping the
 * oldest records. Pure: the input queue is not mutated.
 * @param {!Array<!Object>} queue
 * @param {!Array<!Object>} records
 * @param {number=} cap
 * @return {{queue: !Array<!Object>, dropped: number}} dropped counts
 *     records removed by the cap in this call (0 normally); callers
 *     accumulate and surface it instead of dropping silently.
 */
export function enqueueRecords(queue, records, cap = MAX_QUEUE_RECORDS) {
  let next = queue.concat(records);
  let dropped = 0;
  if (cap > 0 && next.length > cap) {
    dropped = next.length - cap;
    next = next.slice(dropped);
  }
  return {queue: next, dropped};
}

/**
 * Splits the queue into records for the configured device and the
 * rest. Records queued under a previous device id (options edited
 * with a backlog pending) cannot be sent with this device's token —
 * the Worker rejects device mismatches individually inside an
 * otherwise-successful batch — so the caller drops them explicitly
 * and counts them instead of losing them invisibly.
 * @param {!Array<!Object>} queue
 * @param {string} device
 * @return {{sendable: !Array<!Object>, mismatched: number}}
 */
export function partitionQueueByDevice(queue, device) {
  const sendable = queue.filter((record) => record.device === device);
  return {sendable, mismatched: queue.length - sendable.length};
}

/**
 * Whether the queue should be flushed now: on demand (force), at the
 * queue threshold, or when the flush interval has elapsed. Scheduled
 * flushes wait out the backoff retry time after a failure; a forced
 * flush (options just saved, Send now, browser startup) bypasses it,
 * so fixing a wrong token drains the backlog immediately.
 * @param {{queueLength: number, nowMs: number,
 *     lastAttemptMs: ?number, nextRetryAtMs: number,
 *     force: (boolean|undefined)}} args
 * @return {boolean}
 */
export function shouldFlush(args) {
  if (args.queueLength <= 0) return false;
  if (args.force) return true;
  if (args.nowMs < (args.nextRetryAtMs || 0)) return false;
  if (args.queueLength >= FLUSH_QUEUE_THRESHOLD) return true;
  if (args.lastAttemptMs === null || args.lastAttemptMs === undefined) {
    return true;
  }
  return args.nowMs - args.lastAttemptMs >= FLUSH_INTERVAL_MS;
}

/**
 * Whether a heartbeat should be sent now. lastAttemptMs (not last
 * success) gates the period, so a failing endpoint is retried at the
 * heartbeat cadence rather than every alarm tick.
 * @param {{nowMs: number, lastAttemptMs: ?number,
 *     force: (boolean|undefined)}} args
 * @return {boolean}
 */
export function shouldHeartbeat(args) {
  if (args.force) return true;
  if (args.lastAttemptMs === null || args.lastAttemptMs === undefined) {
    return true;
  }
  return args.nowMs - args.lastAttemptMs >= HEARTBEAT_INTERVAL_MS;
}

/**
 * Validates and normalizes options-page values. The endpoint must be
 * https (http only for localhost development). The options page
 * requests an optional host permission for exactly this origin at
 * save time (see hostPermissionPattern), so any self-hosted endpoint
 * works without a manifest edit.
 * @param {!Object} raw {device, token, endpoint, exclude,
 *     allowFullUrl} as stored / entered.
 * @return {{options: !Object, errors: !Array<string>}} options is
 *     always returned normalized; errors lists what must be fixed
 *     before recording can start (empty device/token are errors here
 *     because the options page is where they get fixed).
 */
export function validateOptions(raw) {
  const errors = [];
  const device = typeof raw.device === 'string' ? raw.device.trim() : '';
  const token = typeof raw.token === 'string' ? raw.token.trim() : '';
  let endpoint = typeof raw.endpoint === 'string' ?
      raw.endpoint.trim().replace(/\/+$/, '') : '';
  if (endpoint.length === 0) endpoint = DEFAULT_ENDPOINT;
  if (device.length === 0) errors.push('device id is empty');
  if (token.length === 0) errors.push('write token is empty');
  let endpointOk = false;
  try {
    const parsed = new URL(endpoint);
    endpointOk = parsed.protocol === 'https:' ||
        (parsed.protocol === 'http:' &&
          (parsed.hostname === 'localhost' ||
            parsed.hostname === '127.0.0.1'));
  } catch {
    endpointOk = false;
  }
  if (!endpointOk) {
    errors.push('endpoint must be an https URL (http only for localhost)');
  }
  return {
    options: {
      device,
      token,
      endpoint,
      exclude: normalizePatterns(
          Array.isArray(raw.exclude) ? raw.exclude : []),
      allowFullUrl: raw.allowFullUrl === true,
      enabled: raw.enabled !== false,
    },
    errors,
  };
}

/**
 * Host permission match pattern covering an endpoint, for
 * chrome.permissions.request/contains. Only the endpoint's origin is
 * requested, never all sites; the manifest declares the broader
 * patterns as optional so each user can point the extension at their
 * own self-hosted Worker. Match patterns ignore ports, so
 * http://localhost:8787 maps to http://localhost/*.
 * @param {string} endpoint Normalized endpoint from validateOptions.
 * @return {?string} Pattern such as 'https://example.com/*', or null
 *     when the endpoint is not a valid http(s) URL.
 */
export function hostPermissionPattern(endpoint) {
  let parsed;
  try {
    parsed = new URL(endpoint);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return null;
  }
  return parsed.protocol + '//' + parsed.hostname + '/*';
}

/**
 * Turns a stream of tab/afk/none samples into interval records in the
 * common ingest schema (section 3), emitting only on change. The
 * builder's state is a plain JSON object (snapshot()/restore()) so
 * the MV3 service worker can persist it in chrome.storage.local and
 * survive being killed between samples.
 *
 * Sample shape:
 *   {atMs, kind: 'tab'|'afk'|'none'|'incognito', title, url, audible,
 *    inputActive, reason}
 * 'tab' is the focused window's active tab; 'afk' is system idle
 * (reason 'idle') or lock screen (reason 'lock'); 'none' is no
 * focused browser window; 'incognito' is a focused incognito/
 * private window (presence only — title/url are never read).
 * title/url/audible/inputActive apply to 'tab'; reason applies to
 * 'afk'.
 */
export class IntervalBuilder {
  /**
   * @param {{device: string, exclude: (!Array<string>|undefined),
   *     allowFullUrl: (boolean|undefined), afkMs: (number|undefined),
   *     splitMs: (number|undefined), maxGapMs: (number|undefined)}}
   *     config splitMs/maxGapMs <= 0 disable that rule.
   */
  constructor(config) {
    this.device = config.device;
    this.exclude = normalizePatterns(config.exclude || []);
    this.allowFullUrl = config.allowFullUrl === true;
    this.afkMs = config.afkMs ?? AFK_MS;
    this.splitMs = config.splitMs ?? SPLIT_MS;
    this.maxGapMs = config.maxGapMs ?? MAX_GAP_MS;
    /** @type {?Object} Open interval, or null. */
    this.cur = null;
    this.lastAtMs = 0;
    this.started = false;
  }

  /**
   * Serializable state for chrome.storage.local.
   * @return {!Object}
   */
  snapshot() {
    return {
      cur: this.cur ? {...this.cur} : null,
      lastAtMs: this.lastAtMs,
      started: this.started,
    };
  }

  /**
   * Rebuilds a builder from snapshot() state. Malformed state (old
   * version, corrupted storage) falls back to a fresh builder rather
   * than wedging the extension.
   * @param {!Object} config Same shape as the constructor.
   * @param {*} state
   * @return {!IntervalBuilder}
   */
  static restore(config, state) {
    const builder = new IntervalBuilder(config);
    if (!state || typeof state !== 'object') return builder;
    if (typeof state.lastAtMs !== 'number' ||
        typeof state.started !== 'boolean') {
      return builder;
    }
    builder.lastAtMs = state.lastAtMs;
    builder.started = state.started;
    const cur = state.cur;
    if (cur && typeof cur === 'object' &&
        (cur.kind === 'tab' || cur.kind === 'afk') &&
        typeof cur.startMs === 'number') {
      builder.cur = {
        kind: cur.kind,
        app: typeof cur.app === 'string' ? cur.app : '',
        title: typeof cur.title === 'string' ? cur.title : '',
        domain: typeof cur.domain === 'string' ? cur.domain : null,
        url: typeof cur.url === 'string' ? cur.url : null,
        scheme: typeof cur.scheme === 'string' ? cur.scheme : null,
        audible: cur.audible === true,
        excluded: cur.excluded === true,
        incognito: cur.incognito === true,
        reason: typeof cur.reason === 'string' ? cur.reason : null,
        startMs: cur.startMs,
        inputActive: cur.inputActive === true,
      };
    }
    return builder;
  }

  /**
   * Summary of the open interval for the options-page status line.
   * Carries no title, and an excluded interval shows only as
   * "excluded".
   * @return {?{kind: string, app: string, domain: ?string,
   *     startMs: number}}
   */
  currentSummary() {
    if (!this.cur) return null;
    return {
      kind: this.cur.kind,
      app: this.cur.app,
      domain: (this.cur.excluded || this.cur.incognito) ?
          null : this.cur.domain,
      startMs: this.cur.startMs,
    };
  }

  /**
   * Maps a sample to the interval identity it belongs to, or null for
   * 'none'. Excluded tabs are blanked here, at observation time, so
   * their title/domain/URL never reach storage or the queue.
   * @param {!Object} sample
   * @return {?Object} Desired open-interval fields (minus startMs /
   *     inputActive).
   */
  desiredState(sample) {
    if (sample.kind === 'none') return null;
    if (sample.kind === 'incognito') {
      // Presence only: blanked at observation time, like excluded
      // tabs, so nothing from inside the window can reach storage.
      return {
        kind: 'tab', app: APP_INCOGNITO, title: '', domain: null,
        url: null, scheme: null, audible: false, excluded: false,
        incognito: true, reason: null,
      };
    }
    if (sample.kind === 'afk') {
      return {
        kind: 'afk', app: '', title: '', domain: null, url: null,
        scheme: null, audible: false, excluded: false,
        incognito: false,
        reason: sample.reason === 'lock' ? 'lock' : 'idle',
      };
    }
    const title = truncateTitle(sample.title);
    const domain = domainOf(sample.url);
    const scheme = schemeOf(sample.url);
    if (matchesExclusion(this.exclude,
        {title, domain, url: sample.url})) {
      return {
        kind: 'tab', app: APP_EXCLUDED, title: '', domain: null,
        url: null, scheme: null, audible: false, excluded: true,
        incognito: false, reason: null,
      };
    }
    // Full URL only when the user opted in, only for http(s), and
    // only when short enough to be a real page URL. The Worker strips
    // it again unless meta.allow_full_url is set (section 9).
    let url = null;
    if (this.allowFullUrl && domain !== null &&
        typeof sample.url === 'string' &&
        sample.url.length <= MAX_URL_CHARS) {
      url = sample.url;
    }
    return {
      kind: 'tab', app: APP_BROWSER, title, domain, url,
      scheme: domain === null ? scheme : null,
      audible: sample.audible === true, excluded: false,
      incognito: false, reason: null,
    };
  }

  /**
   * Whether the open interval and a desired state are the same
   * interval. Excluded intervals merge across tabs (nothing about
   * them is recorded, so there is nothing to split on); afk reason
   * changes (idle -> lock) do not split, the first reason is kept —
   * both as in the Windows agent. Audible and (when enabled) full
   * URL are part of the identity so passive time and page changes
   * are bounded accurately.
   * @param {!Object} cur
   * @param {!Object} desired
   * @return {boolean}
   */
  sameInterval(cur, desired) {
    if (cur.kind !== desired.kind) return false;
    if (cur.kind === 'afk') return true;
    if (cur.excluded || desired.excluded) {
      return cur.excluded === desired.excluded;
    }
    if (cur.incognito || desired.incognito) {
      return cur.incognito === desired.incognito;
    }
    return cur.title === desired.title &&
        cur.domain === desired.domain &&
        cur.url === desired.url &&
        cur.scheme === desired.scheme &&
        cur.audible === desired.audible;
  }

  /**
   * Feeds one sample and returns any records completed by it (usually
   * none, one on a change, occasionally a split cut).
   * @param {!Object} sample See the class comment for the shape.
   * @return {!Array<!Object>} Records in the section 3 schema.
   */
  observe(sample) {
    const atMs = Math.floor(sample.atMs);
    // Clock set backwards: ignore samples until time catches up,
    // rather than emitting out-of-order intervals (Windows agent
    // does the same).
    if (this.started && atMs < this.lastAtMs) return [];
    const desired = this.desiredState(sample);
    const active = desired !== null && desired.kind === 'tab' &&
        sample.inputActive === true;
    const out = [];

    // Sleep / browser closed / starved worker: the tab was not being
    // observed during the gap, so close at the last observed sample
    // and leave the gap an unknown blank (section 14-1).
    const gap = this.started && this.maxGapMs > 0 &&
        atMs - this.lastAtMs > this.maxGapMs;
    if (gap && this.cur) {
      const record = this.closeAt(this.lastAtMs);
      if (record) out.push(record);
    }

    if (desired === null) {
      // No focused browser window: close whatever was open and record
      // nothing until focus returns (see the module header).
      if (this.cur) {
        const record = this.closeAt(atMs);
        if (record) out.push(record);
      }
      this.lastAtMs = atMs;
      this.started = true;
      return out;
    }

    if (!this.cur) {
      // First sample (or first after a gap/none): start here, never
      // backdated before observation began.
      this.cur = {...desired, startMs: atMs, inputActive: active};
      this.lastAtMs = atMs;
      this.started = true;
      return out;
    }

    if (this.sameInterval(this.cur, desired)) {
      this.cur.inputActive = this.cur.inputActive || active;
      // A non-audible tab interval is not split while input is
      // inactive: the split chunk would claim the idle minutes
      // before afk detection can trim them back (below). The delay
      // is bounded — input resuming splits at the next sample, and
      // 5 minutes without input becomes afk and closes the interval
      // trimmed. Audible (passive) and afk intervals split normally.
      const canSplit = desired.kind === 'afk' || active ||
          desired.audible;
      if (canSplit && this.splitMs > 0 &&
          atMs - this.cur.startMs >= this.splitMs) {
        const record = this.closeAt(atMs);
        if (record) out.push(record);
        this.cur = {...desired, startMs: atMs, inputActive: active};
      }
      this.lastAtMs = atMs;
      return out;
    }

    // State change: work out where the boundary is. Idle-afk is
    // detected only once the 5-minute threshold has crossed, so the
    // boundary is trimmed back by the threshold (section 7); the
    // estimate is within one sample period of the true last input.
    // Lock, focus changes, tab changes, and resuming from afk are all
    // observed as they happen, so their boundary is now.
    let boundaryMs = atMs;
    if (desired.kind === 'afk' && desired.reason === 'idle' &&
        this.cur.kind === 'tab') {
      boundaryMs = atMs - this.afkMs;
    }
    boundaryMs = Math.min(Math.max(boundaryMs, this.cur.startMs), atMs);
    const record = this.closeAt(boundaryMs);
    if (record) out.push(record);
    this.cur = {...desired, startMs: boundaryMs, inputActive: active};
    this.lastAtMs = atMs;
    return out;
  }

  /**
   * Ends the open interval at endMs (shutdown / tests). The next
   * observe() starts a fresh interval.
   * @param {number} endMs
   * @return {!Array<!Object>} Zero or one record.
   */
  close(endMs) {
    this.started = false;
    if (!this.cur) return [];
    const record = this.closeAt(Math.floor(endMs));
    return record ? [record] : [];
  }

  /**
   * Emits the open interval ending at endMs and clears it.
   * Zero/negative-length intervals are dropped: they carry no time
   * and would risk idempotency-key collisions. The exclusion list is
   * re-checked here with the current patterns, so adding a pattern
   * while a matching tab is open still keeps its title/domain out of
   * the emitted record.
   * @param {number} endMs
   * @return {?Object}
   */
  closeAt(endMs) {
    const cur = this.cur;
    this.cur = null;
    if (!cur || endMs <= cur.startMs) return null;
    const excluded = cur.kind === 'tab' && (cur.excluded ||
        matchesExclusion(this.exclude, cur));
    let app;
    let title;
    let domain;
    let passive;
    let inputActive;
    let meta;
    if (cur.kind === 'afk') {
      app = '';
      title = '';
      domain = null;
      passive = false;
      inputActive = false;
      meta = {reason: cur.reason || 'idle'};
    } else if (cur.incognito) {
      // Presence only: no title, no domain, no audible signal.
      app = APP_INCOGNITO;
      title = '';
      domain = null;
      passive = false;
      inputActive = cur.inputActive;
      meta = {incognito: true};
    } else if (excluded) {
      // Timing only: no title, no domain, no audible/passive signal.
      app = APP_EXCLUDED;
      title = '';
      domain = null;
      passive = false;
      inputActive = cur.inputActive;
      meta = {};
    } else {
      app = APP_BROWSER;
      title = cur.title;
      domain = cur.domain;
      passive = cur.audible;
      inputActive = cur.inputActive;
      meta = {audible: cur.audible};
      if (cur.scheme) meta.scheme = cur.scheme;
      if (cur.url) {
        meta.url = cur.url;
        meta.allow_full_url = true;
      }
    }
    return {
      device: this.device,
      source: SOURCE,
      kind: cur.kind,
      start: new Date(cur.startMs).toISOString(),
      end: new Date(endMs).toISOString(),
      app,
      title,
      domain,
      project: null,
      input_active: inputActive,
      passive,
      schema_version: 1,
      idempotency_key: [this.device, cur.startMs, SOURCE, cur.kind,
        domain || app || 'afk'].join(':'),
      meta,
    };
  }
}
