// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Google Calendar writer for the activity-logging base
 * (DESIGN.md sections 6, 7 step 8, 14-5).
 *
 * Behind configuration: unless GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET,
 * GOOGLE_REFRESH_TOKEN and CALENDAR_IDS are all present, the writer is
 * disabled and every entry point reports that without touching the
 * network. The nightly cron then only computes and stores blocks —
 * no fake writes.
 *
 * Idempotency: every event this writer creates carries private
 * extended properties
 *   activityLogMarker   = "activity-log:{device}:{date}"
 *   activityLogBlockKey = "{device}:{date}:{start_ms}:{app}"
 * A sync lists existing events by the marker, keeps unchanged ones,
 * deletes stale/changed ones, and inserts missing ones. Re-running
 * (including the 5-minute cron split, max 40 inserts per run for the
 * Workers free-tier subrequest limit, section 6) converges instead
 * of duplicating.
 *
 * Privacy (section 14-5): the event title is the app name and the
 * description carries active time and detour notes only. Window/tab
 * title text is NOT written by default; it stays in D1.
 */

import {isTrivialTitle} from './blocks.js';

export const MAX_INSERTS_PER_RUN = 40;
/** Total calendar mutations per run, keeping subrequests under 50. */
export const MAX_MUTATIONS_PER_RUN = 44;

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const CALENDAR_API = 'https://www.googleapis.com/calendar/v3';

/**
 * Parses a JSON-object env var, returning null when absent/malformed.
 * @param {*} raw
 * @return {?Object}
 */
function parseJsonObject(raw) {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw);
    return (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ?
        parsed : null;
  } catch {
    return null;
  }
}

/**
 * Reads calendar configuration from env.
 * CALENDAR_IDS is a JSON map from device-group to calendarId, e.g.
 * {"pc": "...@group.calendar.google.com", "smartphone": "...",
 *  "appropriate": "...", "inappropriate": "..."} (4-calendar
 * paradigm: スマホ利用 / 適切な利用 / 不適切な利用 / PC).
 * DEVICE_GROUPS optionally maps a device to its group, e.g.
 * {"win-home": "pc", "android": "smartphone"}; a device id present
 * directly in CALENDAR_IDS also works. Without DEVICE_GROUPS,
 * "android"/phone-like devices map to "smartphone", the rest to "pc".
 * @param {!Object} env
 * @return {{enabled: boolean, reason: ?string, calendarIds: ?Object,
 *     deviceGroups: ?Object}}
 */
export function calendarConfig(env) {
  const calendarIds = parseJsonObject(env.CALENDAR_IDS);
  const deviceGroups = parseJsonObject(env.DEVICE_GROUPS) || {};
  const missing = [];
  if (!env.GOOGLE_CLIENT_ID) missing.push('GOOGLE_CLIENT_ID');
  if (!env.GOOGLE_CLIENT_SECRET) missing.push('GOOGLE_CLIENT_SECRET');
  if (!env.GOOGLE_REFRESH_TOKEN) missing.push('GOOGLE_REFRESH_TOKEN');
  if (!calendarIds || Object.keys(calendarIds).length === 0) {
    missing.push('CALENDAR_IDS');
  }
  if (missing.length > 0) {
    return {
      enabled: false,
      reason: 'calendar_not_configured: missing ' + missing.join(', '),
      calendarIds,
      deviceGroups,
    };
  }
  return {enabled: true, reason: null, calendarIds, deviceGroups};
}

/**
 * Resolves the calendarId for a device, or null when unmapped.
 * @param {!Object} env
 * @param {string} device
 * @return {?string}
 */
export function resolveCalendarId(env, device, view = null) {
  const {calendarIds, deviceGroups} = calendarConfig(env);
  if (!calendarIds) return null;
  // Phone views of the 4-calendar paradigm resolve by view key
  // (smartphone / appropriate / inappropriate); absent keys skip
  // that view rather than writing it to the wrong calendar.
  if (view && view !== 'pc') {
    return typeof calendarIds[view] === 'string' ?
        calendarIds[view] : null;
  }
  if (typeof calendarIds[device] === 'string') return calendarIds[device];
  const group = deviceGroups[device] ||
      (/android|phone|pixel|iphone/i.test(device) ? 'smartphone' : 'pc');
  return typeof calendarIds[group] === 'string' ? calendarIds[group] : null;
}

/**
 * Deterministic per-block key, stable across recomputation of the
 * same day so cron split runs and re-runs converge.
 * @param {string} device
 * @param {string} date "YYYY-MM-DD" (JST).
 * @param {!Object} block Block from blocks.js.
 * @return {string}
 */
/**
 * Adult-game title masking (2026-12-19): an app/title containing
 * one of these keywords displays as ゲーム, never the actual
 * name, in the event title and description timeline. Configurable
 * via env GAME_TITLE_KEYWORDS (JSON array or comma-separated) or
 * options.gameKeywords; records themselves are unchanged.
 */
export const DEFAULT_GAME_KEYWORDS = [
  // So-called erotic / slang series enumeration (2026-12-19);
  // this time パパ活. Extend via GAME_TITLE_KEYWORDS.
  'パパ活', 'ママ活', '援交', '援助交際', 'セフレ', '出会い系',
  'エロゲ', 'エッチ', 'アダルト', '18禁', 'R18', 'R-18',
  '成人向け', '美少女ゲーム', '淫乱', '痴女', '巨乳', '爆乳',
  'ハメ撮り', 'ヌード', '脱衣', '風俗', 'ソープランド',
  'デリヘル', 'AV女優', '熟女', '人妻', '寝取', 'NTR',
];

/** Parses a keyword-list env value (JSON array or CSV). */
export function parseGameKeywords(raw) {
  if (Array.isArray(raw)) {
    return raw.filter((k) => typeof k === 'string' && k.trim())
        .map((k) => k.trim());
  }
  if (!raw || typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parseGameKeywords(parsed);
  } catch { /* fall through to CSV */ }
  const list = raw.split(',').map((k) => k.trim()).filter(Boolean);
  return list.length ? list : null;
}

/**
 * Display name with adult-game titles masked as ゲーム.
 * Compound names ("A ⇄ B", "A, B") mask per part.
 * @param {?string} name
 * @param {!Array<string>=} keywords
 * @return {?string}
 */
export function maskGameTitle(name, keywords) {
  if (!name || typeof name !== 'string') return name;
  const list = keywords && keywords.length ?
    keywords : DEFAULT_GAME_KEYWORDS;
  const hit = (part) => list.some((k) =>
    part.toLowerCase().includes(k.toLowerCase()));
  for (const sep of [' ⇄ ', ', ']) {
    if (name.includes(sep)) {
      return name.split(sep)
          .map((part) => hit(part) ? 'ゲーム' : part).join(sep);
    }
  }
  return hit(name) ? 'ゲーム' : name;
}

export function blockKey(device, date, block) {
  // Google Calendar stores event times at second precision, so the
  // key uses the floored start second: a millisecond-exact key can
  // never match the event read back, and every re-run would delete
  // and re-insert the whole day (duplicates when the mutation cap
  // defers the deletes).
  // Calendar-presence absences from different scheduled events
  // can share a start second and the app 予定場所; the event ref
  // keeps their keys (and calendar events) distinct.
  const presenceRef = block.calendar_presence &&
      block.calendar_presence.calendar_event_ref;
  return `${device}:${date}:${Math.floor(block.start_ms / 1000)}:` +
      `${maskGameTitle(block.app || '')}` +
      (presenceRef ? `:${presenceRef}` : '');
}

/**
 * Floors a millisecond timestamp to whole seconds, the precision
 * Google Calendar keeps.
 * @param {number} ms
 * @return {number}
 */
function floorToSecondMs(ms) {
  return Math.floor(ms / 1000) * 1000;
}

/**
 * Marker identifying all events of one device-day.
 * @param {string} device
 * @param {string} date
 * @return {string}
 */
export function markerFor(device, date) {
  return `activity-log:${device}:${date}`;
}

export const MEMO_HEADER = '--\nmemo:';
const LEGACY_MEMO_HEADER = '---\nメモ';

/**
 * Extracts the user-written memo from an existing event
 * description. Machine section ends at the marker line; the
 * memo section follows MEMO_HEADER. Text a user appended after
 * the marker without the header is also preserved as memo.
 * @param {?string} description
 * @return {string} Memo text ('' when none).
 */
export function extractMemo(description) {
  if (!description) return '';
  for (const header of [MEMO_HEADER, LEGACY_MEMO_HEADER]) {
    const headerAt = description.indexOf(header);
    if (headerAt >= 0) {
      return description.slice(headerAt + header.length)
          .replace(/^\n/, '').trimEnd();
    }
  }
  const marker = description.match(/^activity-log:[^\n]*$/m);
  if (marker) {
    const rest = description.slice(marker.index + marker[0].length)
        .replace(/^\n+/, '').trimEnd();
    if (rest && !/^(--|---|meta:|memo:|メモ)$/m.test(rest) ||
        (rest && rest.replace(/^(--|---|meta:|memo:|メモ)\n?/gm, '').trim())) {
      return rest.replace(/^(--|---|meta:|memo:|メモ)\n?/gm, '').trim();
    }
  }
  return '';
}

/**
 * Appends the memo section to a machine description.
 * @param {string} description Machine section (ends with marker).
 * @param {string} memo
 * @return {string}
 */
export function withMemo(description, memo) {
  return description + '\n' + MEMO_HEADER + '\n' + (memo || '');
}

/**
 * Formats a duration as Japanese minutes for descriptions:
 * "45秒", "1分", "1.5分", "62分".
 * @param {number} ms
 * @return {string}
 */
const TIME_JST = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Tokyo', hour: '2-digit', minute: '2-digit',
  hour12: false,
});

/**
 * Formats an epoch-ms instant as HH:MM in Asia/Tokyo.
 * @param {number} ms
 * @return {string}
 */
export function formatTimeJst(ms) {
  return TIME_JST.format(new Date(ms));
}

export function formatDurationJa(ms) {
  if (ms < 60_000) return `${Math.round(ms / 1000)}秒`;
  const minutes = ms / 60_000;
  const rounded = Math.round(minutes * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)}分`;
}

/**
 * Builds the Calendar event body for one block. Title = app name,
 * plus the Claude Code prompt head or the media-session playing
 * title when present (owner's choice); description = active time
 * (section 14: span alone misleads), project, detour notes,
 * marker. No other window-title text (14-5).
 * @param {string} device
 * @param {string} date
 * @param {!Object} block
 * @return {!Object}
 */
/**
 * Google Calendar event colorId per app, so the day reads by
 * colour and does not blend into other calendars (e.g. sleep).
 * 1 lavender, 2 sage, 3 grape, 4 flamingo, 5 banana,
 * 6 tangerine, 7 peacock, 8 graphite, 9 blueberry, 10 basil,
 * 11 tomato. Lavender/graphite are avoided (sleep-like / dull);
 * unknown apps hash into the remaining palette, stable per name.
 */
const APP_COLORS = [
  [/edge|chrome|firefox|safari/i, '7'],
  [/claude code/i, '6'],
  [/\bmuse\b/i, '3'],
  [/slack|discord|teams|line/i, '10'],
  [/gmail|mail/i, '11'],
  [/docs|sheets|slides|drive|notion/i, '9'],
  [/youtube|netflix|prime video|twitch/i, '11'],
  [/spotify|music/i, '10'],
  [/unity|code|visual studio|android studio/i, '9'],
  [/amazon|メルカリ|mercari|paypay|bank|証券/i, '5'],
  [/zoom|meet/i, '2'],
  [/calendar|clock|alexa|予定場所/i, '2'],
];
const COLOR_PALETTE = ['2', '3', '4', '5', '6', '7', '9', '10', '11'];

/**
 * Colour for one app name.
 * @param {?string} app
 * @return {string} Google Calendar colorId.
 */
export function colorIdForApp(app) {
  const name = app || '';
  for (const [pattern, colorId] of APP_COLORS) {
    if (pattern.test(name)) return colorId;
  }
  let hash = 0;
  for (const ch of name) hash = (hash * 31 + ch.codePointAt(0)) >>> 0;
  return COLOR_PALETTE[hash % COLOR_PALETTE.length];
}

/**
 * Importance ranking for the event title detail (2026-12-18):
 * the dominant app is the block body, but a weak-but-important
 * item is written on top. Ranked detail candidates:
 *   1. media-session playing title
 *   2. Claude Code prompt head
 *   3. call / payment / confirmation signals among folded
 *      detours (short but consequential; ordinary message apps
 *      get their own blocks and are not promoted)
 *   4. project name
 *   5. domain
 * Intentional Edge needs no detail: Edge itself is the title.
 * @param {!Object} block
 * @return {?string}
 */
const IMPORTANT_DETOUR =
    /電話|call|paypay|支払|決済|bank|証券|確認|認証/i;

/**
 * Working-directory label for the Claude Code title surface:
 * the path after "~/", so "/Users/<name>/work/app" and
 * "~/work/app" both show as "work/app" (2026-12-19, Takuma:
 * ディレクトリを表面に、~/ 以降). The home directory itself
 * shows as "~". A path outside home is shown as-is.
 * @param {?string} cwd
 * @return {?string}
 */
export function directoryLabel(cwd) {
  if (!cwd || typeof cwd !== 'string') return null;
  const path = cwd.trim().replace(/\/+$/, '');
  if (!path) return null;
  if (path === '~') return '~';
  if (path.startsWith('~/')) return path.slice(2) || '~';
  const home = path.match(/^\/(?:Users|home)\/[^/]+(?:\/(.*))?$/);
  if (home) return home[1] || '~';
  const winHome = path.match(
      /^[A-Za-z]:[\\/]Users[\\/][^\\/]+(?:[\\/](.*))?$/);
  if (winHome) {
    return winHome[1] ? winHome[1].replace(/\\/g, '/') : '~';
  }
  return path;
}

export function titleDetailForBlock(block) {
  // Video titles never go in the block title (2026-12-19):
  // title stays the app name (Edge/YouTube), watched titles
  // are listed chronologically in the description.
  if ((block.media_titles || []).length ||
      (block.media_plays || []).length) return null;
  if (block.app === 'Claude Code') {
    // Directory only on the surface (2026-12-19): prompt heads
    // are too long for a title and stay in the description.
    // "Claude Code: projects/activity-logging".
    // Records sent before meta.context existed carry only the
    // project name (cwd basename); use it until re-harvest
    // backfills the full cwd.
    const dir = directoryLabel(block.context && block.context.cwd) ||
        block.project || null;
    const head = (block.titles || []).find(
        (t) => t && !isTrivialTitle(t)) ||
        (block.title && !isTrivialTitle(block.title) ?
          block.title : null);
    if (dir) return dir;
    if (head) return head;
  }
  for (const detour of block.detours || []) {
    // A folded media title from another app is parallel
    // playback, not this block's title (2026-12-19).
    if (detour.title && !detour.media_title) {
      return detour.title;
    }
  }
  for (const detour of block.detours || []) {
    const label = detour.domain || detour.app;
    if (label && IMPORTANT_DETOUR.test(label)) return label;
  }
  return block.project || block.domain || null;
}


/**
 * Display times: rounded to minutes; blocks starting in the same
 * minute as an earlier block shift by 1-minute increments so
 * overlapping blocks (Slack/LINE at 13:00) stay visible instead
 * of stacking exactly. Deterministic order (start, app) keeps
 * diff idempotency stable; records/blocks are unchanged.
 * @param {!Array<!Object>} blocks
 * @return {!Array<!Object>} Blocks with display_start_ms/end_ms.
 */
export function displayTimes(blocks, options = {}) {
  const sorted = [...blocks].sort((a, b) =>
      a.start_ms - b.start_ms || (a.app || '').localeCompare(b.app || ''));
  const usedStarts = new Set();
  const out = sorted.map((block) => {
    let start = Math.round(block.start_ms / 60_000) * 60_000;
    while (usedStarts.has(start)) start += 60_000;
    usedStarts.add(start);
    let end = Math.round(block.end_ms / 60_000) * 60_000;
    if (end <= start) end = start + 60_000;
    return {...block, display_start_ms: start, display_end_ms: end};
  });
  if (options.singleLine) {
    // Smartphone: one column. Display spans never overlap; each
    // ends at or before the next block's display start.
    for (let i = 0; i + 1 < out.length; i++) {
      if (out[i].display_end_ms > out[i + 1].display_start_ms) {
        out[i].display_end_ms = out[i + 1].display_start_ms;
      }
      if (out[i].display_end_ms <= out[i].display_start_ms) {
        out[i].display_end_ms = out[i].display_start_ms + 60_000;
        out[i + 1].display_start_ms = out[i].display_end_ms;
        if (out[i + 1].display_end_ms <= out[i + 1].display_start_ms) {
          out[i + 1].display_end_ms =
              out[i + 1].display_start_ms + 60_000;
        }
      }
    }
  }
  return out;
}

const GAP_LABELS = {
  screen_off: '画面OFF',
  lock: '画面OFF（ロック）',
  sleep: '睡眠・画面OFF',
  home: 'ホーム画面',
  afk: '離席・無操作',
  idle: '離席・無操作',
  short_use: '短い利用のみ',
  screen_off_short_use: '画面OFF＋短い利用のみ',
  lock_short_use: '画面OFF（ロック）＋短い利用のみ',
  sleep_short_use: '睡眠・画面OFF＋短い利用のみ',
  unknown: '記録なし',
};


/** One-line format (2026-12-19, Takuma): いつ・どこ・何・
 * どのくらい・なぜ. `14:36–14:39（3分）GitHub /
 * activity-logging — 拡張機能の場所確認`. Purpose comes only
 * from existing context (annotation / prompt head); never
 * invented, omitted when unknown. */
const DOMAIN_LABELS = {
  'github.com': 'GitHub', 'youtube.com': 'YouTube',
  'www.youtube.com': 'YouTube', 'google.com': 'Google',
  'www.google.com': 'Google', 'calendar.google.com': 'Google Calendar',
  'mail.google.com': 'Gmail', 'docs.google.com': 'Google Docs',
  'drive.google.com': 'Google Drive', 'instagram.com': 'Instagram',
  'www.instagram.com': 'Instagram', 'x.com': 'X', 'twitter.com': 'X',
  'amazon.co.jp': 'Amazon', 'www.amazon.co.jp': 'Amazon',
};
function cleanText(text, max = 40) {
  if (!text || typeof text !== 'string') return null;
  let t = text.replace(/\s+/g, ' ').trim();
  if (!t) return null;
  if (t.length > max) t = t.slice(0, max - 1).trimEnd() + '…';
  return t;
}
function purposeForBlock(block, allowContext = true) {
  const ann = (block.annotations || []).map((a) => a.title)
      .find((t) => t && !isTrivialTitle(t));
  if (ann) return cleanText(ann, 44);
  const prompts = allowContext ? [
    ...((block.context && block.context.prompts) || []),
    ...(block.app === 'Claude Code' ? (block.titles || []) : []),
  ] : [];
  for (const prompt of prompts) {
    const t = (prompt || '').trim();
    if (!t || isTrivialTitle(t)) continue;
    // Tool output / commands are not purpose.
    if (/^(fatal:|error:|warning:|\$ |git |npm |node |curl )/.test(t)) continue;
    if (/^[0-9a-f]{7,}\.\.[0-9a-f]{7,}/.test(t)) continue;
    return cleanText(t.replace(/^はい[、,]\s*/, ''), 44);
  }
  return null;
}
function browserWhat(block) {
  const title = cleanText(block.title ||
      (block.titles || []).find((t) => t), 60);
  if (!title) return null;
  if ((block.domain || '').includes('github.com')) {
    const m = title.match(/^([\w.-]+)(?:\/[^\s]+)?(?:\s+at\s+\S+)?\s*[·|]/) ||
        title.match(/([\w.-]+)\/([\w.-]+)/);
    if (m) return m[2] && title.includes('/') && !title.includes('·') ?
      m[2] : m[1];
  }
  return cleanText(title.split(/\s*[|｜·]\s*/)[0]
      .replace(/\s+-\s+[^-]{2,30}$/, ''), 40);
}
export function blockLineForBlock(block, mask = (x) => x) {
  const app = mask(block.app || '不明');
  let where = app;
  let what = null;
  if (block.calendar_presence) {
    // Absence from a scheduled event's place: the title carries
    // it ('<event_title> · 離席'), app stays 予定場所.
    where = block.title || app;
  } else if (block.app === 'Claude Code') {
    // Empty/injected titles still show the project: directory
    // basename first, project field as fallback. A generic
    // subdirectory basename (cwd wandered into src/docs/hw
    // mid-session, 2026-12-20) must not mask a real project name.
    const dir = directoryLabel(block.context && block.context.cwd) ||
        block.project || null;
    what = dir ? dir.split('/').filter(Boolean).pop() || dir : null;
    if (block.project && what && what !== block.project &&
        /^(src|docs?|hw|test|tests|lib|app|bin|build|dist|node_modules)$/i
            .test(what)) {
      what = block.project;
    }
  } else if (block.domain) {
    where = DOMAIN_LABELS[block.domain] || block.domain;
    what = browserWhat(block);
    if (what && (what === where || what === block.domain)) what = null;
  } else {
    const detail = titleDetailForBlock(block);
    if (detail && detail !== app && !block.media_titles?.length) {
      what = cleanText(detail, 40);
    }
  }
  const cwdBase = block.context && block.context.cwd ?
      block.context.cwd.split('/').filter(Boolean).pop() : null;
  let purpose = purposeForBlock(block,
      block.app === 'Claude Code' || (what && cwdBase === what));
  if (purpose && (purpose === what || purpose === where)) purpose = null;
  const start = formatTimeJst(block.start_ms);
  const end = formatTimeJst(block.end_ms);
  const spanMs = Math.max(0, block.end_ms - block.start_ms);
  const duration = spanMs < 60_000 ? formatDurationJa(spanMs) :
      `${Math.max(1, Math.round(spanMs / 60_000))}分`;
  const place = what ? `${mask(where)} / ${mask(what)}` : mask(where);
  return `${start}–${end}（${duration}）${place}` +
      (purpose ? ` — ${mask(purpose)}` : '');
}

/**
 * Formats a calendar-presence confidence: 0..1 or 0..100 numbers
 * as a percent, label strings as-is, unknown as null.
 * @param {?(number|string)} confidence
 * @return {?string} e.g. '80%'.
 */
export function formatConfidence(confidence) {
  if (typeof confidence === 'number' && Number.isFinite(confidence)) {
    const percent = confidence <= 1 ? confidence * 100 : confidence;
    return `${Math.round(percent)}%`;
  }
  if (typeof confidence === 'string' && confidence.trim()) {
    return confidence.trim();
  }
  return null;
}

export function eventBodyForBlock(device, date, block, options = {}) {
  const gameKeywords = options.gameKeywords;
  const mask = (name) => maskGameTitle(name, gameKeywords);
  const lines = [blockLineForBlock(block, mask)];
  // Calendar-presence absence: time-first probable leave/return
  // with confidence, plus the scheduled window when known. An
  // unpaired leave says what its end actually is (scheduled end
  // or the record window), never a fabricated return.
  const presence = block.calendar_presence;
  if (presence) {
    const confidenceSuffix = (confidence) => {
      const formatted = formatConfidence(confidence);
      return formatted ? `（確度 ${formatted}）` : '';
    };
    if (presence.scheduled_start_ms != null &&
        presence.scheduled_end_ms != null) {
      lines.push(`${formatTimeJst(presence.scheduled_start_ms)}–` +
          `${formatTimeJst(presence.scheduled_end_ms)} 予定`);
    }
    if (presence.leave_ms != null) {
      lines.push(`${formatTimeJst(presence.leave_ms)} たぶん出た` +
          confidenceSuffix(presence.leave_confidence));
    }
    if (presence.return_ms != null) {
      lines.push(`${formatTimeJst(presence.return_ms)} たぶん戻った` +
          confidenceSuffix(presence.return_confidence));
    } else {
      lines.push(`${formatTimeJst(block.end_ms)} ` +
          (presence.end_source === 'scheduled_end' ?
              '予定終了まで離席として記録（戻り未検出）' :
              '記録範囲の終わりまで離席として記録（戻り未検出）'));
    }
  }
  // Long blank before this block, labelled by reason so a bug
  // (記録なし) reads differently from intentional non-use
  // (画面OFF / ホーム / 短い利用のみ). Short gaps stay silent
  // to avoid clutter (2026-12-19).
  if (block.gap_before_ms >= 15 * 60_000 && block.gap_before_kind &&
      block.gap_before_kind !== 'none' &&
      // PC calendar merges devices; a per-device gap from
      // midnight would mislabel other devices' activity.
      !(device !== 'android' &&
        formatTimeJst(block.start_ms - block.gap_before_ms) ===
            '00:00')) {
    const gapStart = block.start_ms - block.gap_before_ms;
    const hours = block.gap_before_ms / 3600_000;
    const duration = hours >= 1 ?
      `${Math.round(hours * 10) / 10}時間` :
      formatDurationJa(block.gap_before_ms);
    lines.push(`${formatTimeJst(gapStart)}–` +
        `${formatTimeJst(block.start_ms)} ` +
        `${GAP_LABELS[block.gap_before_kind] || '記録なし'}` +
        `（${duration}）`);
  }
  if (block.action_exception) {
    lines.push(`${formatTimeJst(block.start_ms)}–${formatTimeJst(block.end_ms)} 操作${block.action_count}回（短いやり取り）`);
  }
  for (const gap of (block.connected_gaps || []).slice(0, 5)) {
    lines.push(`${formatTimeJst(gap.start_ms)}–` +
        `${formatTimeJst(gap.end_ms)} ` +
        `${GAP_LABELS[gap.kind] || '記録なし'}`);
  }
  if (block.pattern && block.pattern.type === 'round-trip') {
    lines.push(`${formatTimeJst(block.start_ms)}–${formatTimeJst(block.end_ms)} ${block.pattern.apps.map(mask).join(' ⇄ ')}` +
        `（${block.pattern.switches}回切替）`);
  }
  const plays = [
    ...(block.media_plays || []).map((m) => ({...m, parallel: false})),
    ...(block.parallel_media || []).map((m) => ({...m, parallel: true})),
  ].sort((a, b) => a.start_ms - b.start_ms);
  const seenPlays = new Set();
  for (const media of plays) {
    const key = `${media.start_ms}|${media.title}`;
    if (seenPlays.has(key)) continue;
    seenPlays.add(key);
    lines.push(`${formatTimeJst(media.start_ms)}–` +
        `${formatTimeJst(media.end_ms)} ` +
        `${mask(media.app)}「${mask(media.title)}」` +
        (media.parallel ? '（並行）' : ''));
  }
  // Legacy blocks without play times still list titles.
  if (!plays.length) {
    for (const title of block.media_titles || []) {
      lines.push(`${formatTimeJst(block.start_ms)}–${formatTimeJst(block.end_ms)} 「${mask(title)}」`);
    }
  }
  // Constituents as a chronological mini-timeline (HH:MM App
  // duration), main stretches interleaved with folded detours,
  // instead of an aggregated app list (2026-12-18). Legacy
  // blocks without a timeline fall back to their detour notes
  // in time order.
  const timeline = (block.timeline && block.timeline.length) ?
    block.timeline :
    [...(block.detours || [])]
        .sort((a, b) => (a.start_ms ?? 0) - (b.start_ms ?? 0))
        .map((d) => ({
          app: d.domain || d.app || '不明',
          title: d.title || null,
          start_ms: d.start_ms ?? null,
          active_ms: d.active_ms,
          detour_candidate: Boolean(d.detour_candidate),
        }));
  const shownTimeline = (block.timeline && block.timeline.length > 1) ||
      !(block.timeline && block.timeline.length) ? timeline : [];
  for (const entry of shownTimeline) {
    const label = mask(entry.app);
    const candidate = (entry.detour_candidate ? '（detour候補）' : '') +
        (entry.parallel ? '（並行）' : '');
    const time = `${formatTimeJst(entry.start_ms ?? block.start_ms)} `;
    lines.push(`${time}${label} ${formatDurationJa(entry.active_ms)}` +
        candidate);
  }
  for (const ann of (block.annotations || []).slice(1)) {
    lines.push(`${formatTimeJst(ann.start_ms ?? block.start_ms)}–${formatTimeJst(ann.end_ms ?? block.end_ms)} ${mask(ann.title)}`);
  }
  for (const audio of block.audio_segments || []) {
    const at = (offsetSec) =>
      formatTimeJst(audio.start_ms + Math.round((offsetSec || 0) * 1000));
    // Timestamped CED label sequence when present (DayLog v3.8);
    // older records fall back to averaged label percents.
    const labelSeq = (audio.label_events || []).slice(0, 12).map((e) =>
      `${at(e.start_offset_sec)} ${e.label}`).join(' · ');
    const labels = labelSeq || (audio.labels || []).map((l) =>
      `${l.label} ${l.percent}%`).join(' · ');
    lines.push(`${formatTimeJst(audio.start_ms)}–` +
        `${formatTimeJst(audio.end_ms)} ${mask(audio.scene || '音声')}` +
        (labels ? `（${labels}）` : ''));
    const transcriptLines = (audio.transcript_lines || []).slice(0, 12);
    if (transcriptLines.length) {
      for (const line of transcriptLines) {
        lines.push(`${at(line.offset_sec)} ${mask(cleanText(line.text, 120))}`);
      }
    } else if (audio.transcript) {
      lines.push(`${formatTimeJst(audio.start_ms)} ` +
          mask(cleanText(audio.transcript, 80)));
    }
  }
  for (const he of block.home_events || []) {
    lines.push(`${formatTimeJst(he.at_ms)} ` +
        (he.type === 'home_leave' ? '家を出た' : '家に帰った'));
  }
  // Unpaired calendar-presence return: point annotation on the
  // block it fell inside (no absence block of its own).
  for (const note of block.calendar_presence_notes || []) {
    const parts = [];
    if (note.event_title) parts.push(mask(note.event_title));
    const confidence = formatConfidence(note.confidence);
    if (confidence) parts.push(`確度 ${confidence}`);
    lines.push(`${formatTimeJst(note.at_ms)} たぶん戻った` +
        (parts.length ? `（${parts.join('、')}）` : ''));
  }
  for (const rel of block.related || []) {
    const proj = rel.project ? ` / ${rel.project}` : '';
    lines.push(`${formatTimeJst(rel.start_ms ?? block.start_ms)}–${formatTimeJst(rel.end_ms ?? block.end_ms)} ${rel.device} ${mask(rel.app)}${proj}`);
  }
  // Time-first lines, then meta, then memo (2026-12-19, Takuma).
  lines.push('--', 'meta:', markerFor(device, date), '--', 'memo:',
      block.memo || '');
  // Title = dominant app name + highest-importance detail.
  const app = mask(block.app || '不明');
  // Persona emphasis: decrease is the most visible thing on
  // the calendar (tomato + prefix), increase is basil, generic
  // smartphone use recedes (graphite).
  // Cluster colour (2026-12-19): judgement is an attribute,
  // not duplicated calendar events.
  // Muse override (2026-12-19, Takuma): Muse's genre is
  // mixed, so it is not the Productivity/Social・Work colour.
  // It keeps its own distinct purple (grape, as before),
  // overriding cluster colour — including round-trips such
  // as "Muse ⇄ Calendar". Personal moves to flamingo so
  // purple stays Muse-only.
  const isMuse = /\bmuse\b/i.test(app);
  const clusterColor = isMuse ? '3' :
    {'Internet Browsing': '9',
      'Social・Work': '10', 'Personal': '4', 'Economy': '5',
      'Other': '8'}[block.cluster] || null;
  const prefix = '';
  return {
    summary: prefix + lines[0],
    // Calendar-presence absences read as calendar (sage), not
    // the graphite Other cluster.
    colorId: block.calendar_presence ? '2' :
        clusterColor || colorIdForApp(block.app),
    description: lines.join('\n'),
    start: {
      dateTime: new Date(block.display_start_ms ??
          Math.round(block.start_ms / 60_000) * 60_000).toISOString(),
      timeZone: 'Asia/Tokyo',
    },
    end: {
      // A sub-second block still needs end after start.
      dateTime: new Date(Math.max(
          block.display_end_ms ??
              Math.round(block.end_ms / 60_000) * 60_000,
          (block.display_start_ms ??
              Math.round(block.start_ms / 60_000) * 60_000) +
              60_000)).toISOString(),
      timeZone: 'Asia/Tokyo',
    },
    extendedProperties: {
      private: {
        activityLogMarker: markerFor(device, date),
        activityLogBlockKey: blockKey(device, date, block),
      },
    },
  };
}

/**
 * Exchanges the refresh token for an access token.
 * @param {!Object} env
 * @param {function(string, !Object=): !Promise<!Response>=} fetchFn
 *     Injectable for tests.
 * @return {!Promise<string>}
 */
export async function getAccessToken(env, fetchFn = fetch) {
  const response = await fetchFn(TOKEN_URL, {
    method: 'POST',
    headers: {'content-type': 'application/x-www-form-urlencoded'},
    body: new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      refresh_token: env.GOOGLE_REFRESH_TOKEN,
      grant_type: 'refresh_token',
    }).toString(),
  });
  if (!response.ok) {
    throw new Error('google token exchange failed: HTTP ' + response.status);
  }
  const json = await response.json();
  if (!json.access_token) {
    throw new Error('google token exchange returned no access_token');
  }
  return json.access_token;
}

/**
 * Lists existing marker events for one device-day (paginated, capped).
 * @param {string} calendarId
 * @param {string} device
 * @param {string} date
 * @param {string} accessToken
 * @param {function(string, !Object=): !Promise<!Response>} fetchFn
 * @return {!Promise<!Array<!Object>>}
 */
async function listMarkerEvents(calendarId, device, date, accessToken,
    fetchFn) {
  const dayStartMs = Date.parse(date + 'T00:00:00+09:00');
  const items = [];
  let pageToken;
  for (let page = 0; page < 3; page++) {
    const params = new URLSearchParams({
      timeMin: new Date(dayStartMs).toISOString(),
      timeMax: new Date(dayStartMs + 24 * 3600_000).toISOString(),
      singleEvents: 'true',
      maxResults: '250',
      privateExtendedProperty:
          'activityLogMarker=' + markerFor(device, date),
      // Only fields the diff reads; descriptions are the bulk.
      fields: 'items(id,summary,description,colorId,start,end,' +
          'extendedProperties),nextPageToken',
    });
    if (pageToken) params.set('pageToken', pageToken);
    const response = await fetchFn(
        `${CALENDAR_API}/calendars/${encodeURIComponent(calendarId)}` +
        `/events?${params.toString()}`,
        {headers: {authorization: 'Bearer ' + accessToken}});
    if (!response.ok) {
      throw new Error('calendar list failed: HTTP ' + response.status);
    }
    const json = await response.json();
    items.push(...(json.items || []));
    pageToken = json.nextPageToken;
    if (!pageToken) break;
  }
  return items;
}

/**
 * Whether an existing event already matches the desired body.
 * @param {!Object} existing Calendar event resource.
 * @param {!Object} desired Body from eventBodyForBlock.
 * @return {boolean}
 */
function eventMatches(existing, desired) {
  const startMs = Date.parse(
      (existing.start && (existing.start.dateTime || existing.start.date)) ||
      '');
  const endMs = Date.parse(
      (existing.end && (existing.end.dateTime || existing.end.date)) || '');
  // Compare at second precision: Google truncates stored times to
  // seconds, and events written before this fix carry keys/bodies
  // computed from millisecond block times.
  return existing.summary === desired.summary &&
      (existing.colorId || null) === (desired.colorId || null) &&
      (existing.description || '') === desired.description &&
      floorToSecondMs(startMs) ===
          floorToSecondMs(Date.parse(desired.start.dateTime)) &&
      floorToSecondMs(endMs) ===
          floorToSecondMs(Date.parse(desired.end.dateTime));
}

/**
 * Syncs one device-day's blocks to its calendar.
 * Disabled configuration: returns immediately, no network.
 * At most maxInserts inserts (default 40, section 6) and
 * MAX_MUTATIONS_PER_RUN total mutations happen per call; the rest is
 * reported as remaining for the next cron run.
 * @param {!Object} env
 * @param {string} device
 * @param {string} date "YYYY-MM-DD" (JST).
 * @param {!Array<!Object>} blocks Desired blocks for the day.
 * @param {!Object=} options {fetchFn, accessToken, maxInserts}
 * @return {!Promise<!Object>} {enabled, calendar_id, inserted:
 *     [{block_key, event_id}], kept: [{block_key, event_id}],
 *     deleted: [eventId], remaining_inserts, remaining_deletes,
 *     reason?}
 */
export async function syncBlocksToCalendar(env, device, date, blocks,
    options = {}) {
  const config = calendarConfig(env);
  const empty = {
    inserted: [], kept: [], deleted: [],
    remaining_inserts: 0, remaining_deletes: 0,
  };
  if (!config.enabled) {
    return {enabled: false, reason: config.reason, calendar_id: null,
      ...empty};
  }
  const calendarId = resolveCalendarId(env, device, options.view);
  if (!calendarId) {
    return {enabled: false, reason: 'no_calendar_for_device',
      calendar_id: null, ...empty};
  }
  const fetchFn = options.fetchFn || fetch;
  const maxInserts = options.maxInserts ?? MAX_INSERTS_PER_RUN;
  const accessToken = options.accessToken ||
      await getAccessToken(env, fetchFn);
  const authHeaders = {authorization: 'Bearer ' + accessToken};

  const desired = new Map();
  for (const block of displayTimes(blocks,
      {singleLine: options.singleLine ?? device === 'android'})) {
    desired.set(blockKey(device, date, block),
        eventBodyForBlock(device, date, block,
            {gameKeywords: parseGameKeywords(
                env.GAME_TITLE_KEYWORDS)}));
  }
  const existing = await listMarkerEvents(
      calendarId, device, date, accessToken, fetchFn);
  // Preserve user memos: matched by block identity (extended
  // property key), the memo from the existing event is carried
  // into the desired body, so a rewrite never overwrites it and
  // an otherwise-unchanged event with a memo is kept as-is.
  for (const event of existing) {
    const key = event.extendedProperties &&
        event.extendedProperties.private &&
        event.extendedProperties.private.activityLogBlockKey;
    if (key && desired.has(key)) {
      const memo = extractMemo(event.description);
      if (memo) {
        const body = desired.get(key);
        body.description = withMemo(
            body.description.slice(
                0, body.description.indexOf('\n' + MEMO_HEADER)),
            memo);
      }
    }
  }

  const kept = [];
  const toDelete = []; // event ids: stale or changed
  const presentKeys = new Set();
  for (const event of existing) {
    const key = event.extendedProperties &&
        event.extendedProperties.private &&
        event.extendedProperties.private.activityLogBlockKey;
    let matchedKey = null;
    if (key && desired.has(key) && !presentKeys.has(key) &&
        eventMatches(event, desired.get(key))) {
      matchedKey = key;
    } else {
      // Fallback by content: events written before the block key
      // moved to second precision carry a millisecond key that no
      // longer equals the desired key, but their summary,
      // description and floored times still identify the block.
      // Keeping them avoids a delete/re-insert churn of the whole
      // day, and a second copy of the same block finds its key
      // already present and is deleted as a duplicate.
      for (const [desiredKey, body] of desired) {
        if (!presentKeys.has(desiredKey) && eventMatches(event, body)) {
          matchedKey = desiredKey;
          break;
        }
      }
    }
    if (matchedKey) {
      kept.push({block_key: matchedKey, event_id: event.id});
      presentKeys.add(matchedKey);
    } else {
      toDelete.push(event.id);
    }
  }
  const toInsert = [...desired.entries()]
      .filter(([key]) => !presentKeys.has(key));

  // Deletes first: if the mutation cap defers work, deferred
  // inserts merely wait for the next run, while deferred deletes
  // would leave duplicates visible alongside fresh inserts.
  let mutations = 0;
  const deleted = [];
  for (const eventId of toDelete) {
    if (mutations >= MAX_MUTATIONS_PER_RUN) break;
    const response = await fetchFn(
        `${CALENDAR_API}/calendars/${encodeURIComponent(calendarId)}` +
        `/events/${encodeURIComponent(eventId)}`,
        {method: 'DELETE', headers: authHeaders});
    // 404/410: already gone, which is the desired end state.
    if (!response.ok && response.status !== 404 &&
        response.status !== 410) {
      throw new Error('calendar delete failed: HTTP ' + response.status);
    }
    deleted.push(eventId);
    mutations++;
  }
  const inserted = [];
  for (const [key, body] of toInsert) {
    if (inserted.length >= maxInserts ||
        mutations >= MAX_MUTATIONS_PER_RUN) break;
    const response = await fetchFn(
        `${CALENDAR_API}/calendars/${encodeURIComponent(calendarId)}/events`,
        {
          method: 'POST',
          headers: {...authHeaders, 'content-type': 'application/json'},
          body: JSON.stringify(body),
        });
    if (!response.ok) {
      throw new Error('calendar insert failed: HTTP ' + response.status);
    }
    const json = await response.json();
    inserted.push({block_key: key, event_id: json.id});
    mutations++;
  }
  return {
    enabled: true,
    reason: null,
    calendar_id: calendarId,
    inserted,
    kept,
    deleted,
    remaining_inserts: toInsert.length - inserted.length,
    remaining_deletes: toDelete.length - deleted.length,
  };
}
