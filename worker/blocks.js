// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Block formation for the activity-logging base (DESIGN.md
 * section 7, with the section 14 additions). Pure deterministic code: records
 * in, calendar blocks + coverage out. No network, no storage.
 *
 * Records are the common ingest schema (section 3). Times may be given
 * as start_ms/end_ms (epoch milliseconds, what D1 stores) or as ISO
 * strings in start/end. All output times are epoch milliseconds, with
 * ISO copies in start/end for convenience.
 *
 * Pipeline (section 7):
 *   0. normalize + dedupe; launcher/home records reclassified as
 *      'home' gap markers (base layer, not peer activity)
 *   1. heartbeat merge (same app/title, gap <= 10s) + flood (gap <= 5s
 *      counted as active)
 *   2. AFK trim: on PC, a wholly input-inactive non-passive stretch of
 *      >= 5min, or a stretch overlapped by an afk marker of >= 5min, is
 *      trimmed retroactively (the whole stretch, not just past 5min).
 *      Passive activity (Claude running, audio, calls) is kept. Phone
 *      sessions already end at screen-off, so no AFK trim there.
 *   3. block formation per device: foreground < 10s dropped
 *      (detail-layer points exempt); same-app
 *      reappearance merges across a gap <= 10min only when the gap is
 *      idle/afk/screen-off or unknown-but-short; detours < 2min fold
 *      into a neighbouring block's notes; >= 2min is its own block.
 *      EVERY merge/fold has a distance cap (section 14: the prototype's
 *      first version folded across a 01:39-06:53 sleep gap; that must
 *      never happen again — see the regression tests).
 *   5. session boundaries: > 15min gap = device session boundary,
 *      > 30min = working-sphere boundary.
 *   6. detour candidates: A-B-A return pattern with B independent.
 *      Labelled candidate only, never asserted. Overlapping blocks
 *      resolve to the dominant app by active time; the weaker one
 *      survives as a detour note in the description.
 *
 * Span vs active (section 14): a block's span (end-start, including
 * merged idle gaps and folded detours) and its active time (union of
 * the main app's own intervals) are kept separate. Calendar
 * descriptions must carry the active time; see calendar.js.
 */

export const DEFAULT_OPTIONS = {
  heartbeatGapMs: 10_000,
  floodMs: 5_000,
  afkMs: 5 * 60_000,
  noiseMs: 5_000,
  // A Claude Code segment needs at least this span to stand as a
  // block (2026-12-20 live data: isolated 7-25s empty-title Stop
  // intervals were fragments, not work; a real 30s+ run stays).
  claudeMinBlockMs: 30_000,
  mergeGapMs: 10 * 60_000,
  detourMaxMs: 2 * 60_000,
  sessionGapMs: 15 * 60_000,
  sphereGapMs: 30 * 60_000,
  anchorWindowMs: 30 * 60_000,
  // Edge foreground at/above this active time is intentional use
  // (2026-12-18): it stays an independent block, never folded into
  // or merged with neighbouring blocks. Shorter Edge
  // stretches fold/merge as before. 5min matches the AFK/absorb
  // threshold already used in this pipeline.
  edgeIndependentMs: 5 * 60_000,
  // Foreground shorter than this is not something the owner did;
  // it is not recorded as a block at all (2026-12-18).
  minForegroundMs: 10_000,
  // A sequence of short (< 3min each) search/browser stretches
  // (Google app -> Edge -> ...) is one search activity, not
  // fragments (2026-12-18): consecutive such segments merge into
  // one block titled with the joined app names, e.g.
  // "Google, Edge". Gaps between them must also be short.
  searchSeriesMaxMs: 3 * 60_000,
  searchSeriesGapMs: 2 * 60_000,
  // Pattern detection (2026-12-19): rapid A-B-A(-B...) alternation
  // is one round-trip episode; passive media overlapping a
  // different foreground app is parallel playback, not that
  // app's own title. See detectRoundTrips/attachParallelMedia.
  roundTripGapMs: 90_000,
  roundTripSegmentMaxMs: 3 * 60_000,
  roundTripSpanMaxMs: 20 * 60_000,
  parallelMediaTitleMinMs: 60_000,
  // Short communication exception (2026-12-19): a LINE exchange
  // finishes in ~30s, under the 3min phone threshold, but carries
  // many actions (interactions, notification-seen, in-app
  // transitions, rapid unlock-reply-lock fragments). Keep it as
  // its own block when action count/density passes.
  shortCommMinMs: 10_000,
  shortCommActionMin: 5,
  shortCommDensityPerMin: 6,
  // Calendar-presence absence blocks (source 'calendar-presence')
  // shorter than this are detection noise, not a real leave.
  calendarPresenceMinMs: 3 * 60_000,
  // 'pc' | 'phone'. Phone disables AFK trim (screen-off ends sessions).
  deviceType: 'pc',
};

/** Kinds that mark known non-activity rather than activity itself. */
const GAP_KINDS = new Set([
  'afk', 'idle', 'screen_off', 'sleep', 'lock', 'unlock', 'home',
]);
/** Gap kinds across which a same-app merge is allowed (within cap). */
const MERGEABLE_GAP_KINDS = new Set(
    ['afk', 'idle', 'screen_off', 'lock', 'home']);

/**
 * Phone launcher / home apps are the base layer other apps run on
 * top of, not peer activity (2026-12-18): time in the launcher is
 * home/idle background. It gets no calendar block of its own, the
 * gap is classified 'home' rather than unknown, and a long launcher
 * stretch breaks same-app merging (the merge distance cap applies,
 * so returning to an app after a long home stretch starts a new
 * block instead of one fake continuous block).
 * Matched by package (meta.package, or title when the collector puts
 * the package there) or by display label. Override via
 * options.launcherPackages / options.launcherApps, or the Worker env
 * LAUNCHER_PACKAGES (comma-separated, replaces the package defaults).
 */
export const DEFAULT_LAUNCHER_PACKAGES = [
  'ginlemon.flowerfree', // Smart Launcher
  'com.google.android.apps.nexuslauncher', // Pixel Launcher
  'com.google.android.launcher',
  'com.android.launcher3',
  'com.android.launcher',
  'com.sec.android.app.launcher', // One UI Home
  'com.miui.home', // MIUI / HyperOS
  'com.huawei.android.launcher',
  'com.oppo.launcher',
  'com.oneplus.launcher',
  'com.sonymobile.home',
  'com.lge.launcher3',
  'com.microsoft.launcher',
  'com.teslacoilsw.launcher', // Nova
  'org.teslacoilsw.launcher',
  'ch.deletescape.lawnchair.plah', // Lawnchair
  'app.lawnchair',
  'com.actionlauncher.playstore',
  'com.anddoes.launcher', // Apex
  'com.gau.go.launcherex',
];
/** Launcher display labels, for records without a package name. */
export const DEFAULT_LAUNCHER_APPS = [
  'Smart Launcher', 'Pixel Launcher', 'One UI Home', 'MIUI Home',
  'Nova Launcher', 'Lawnchair', 'Microsoft Launcher', 'Home',
  // PC agents' marker for "no foreground window": the bare desktop is
  // the PC's home screen, not an app called "(none)".
  '(none)',
];

/**
 * Whether a normalized record is a launcher/home record.
 * @param {!Object} r Normalized record.
 * @param {!Object} opts Options (launcherPackages/launcherApps).
 * @return {boolean}
 */
function isLauncherRecord(r, opts) {
  const packages = opts.launcherPackages || DEFAULT_LAUNCHER_PACKAGES;
  const pkg = (r.meta && typeof r.meta.package === 'string') ?
      r.meta.package : r.title;
  if (pkg && packages.includes(pkg)) return true;
  const apps = opts.launcherApps || DEFAULT_LAUNCHER_APPS;
  return Boolean(r.app && apps.includes(r.app));
}

/**
 * Android system intrusions (notification shade, permission
 * dialogs, installers, choosers) are forced on the user, not
 * foreground activity he chose (2026-12-18). They form no block;
 * the time reads as a home gap. Matched by package or label,
 * overridable via options.systemPackages / options.systemApps.
 */
export const DEFAULT_SYSTEM_PACKAGES = [
  'com.android.systemui',
  'com.google.android.permissioncontroller',
  'com.android.permissioncontroller',
  'com.google.android.packageinstaller',
  'com.android.packageinstaller',
  'com.android.intentresolver',
  'com.google.android.gms', // Google Play services
  'com.google.android.gsf', // Google Services Framework
  'com.google.android.configupdater',
  'com.google.android.captiveportallogin',
  'com.android.captiveportallogin',
  'com.google.android.documentsui', // file picker
  'com.android.documentsui',
  'com.google.android.apps.wellbeing',
  'com.android.bluetooth',
  'com.android.nfc',
  'com.android.printspooler',
  'com.google.android.apps.restore',
  'com.google.android.apps.setupwizard',
  'com.android.emergency',
  'com.google.android.safetycenter.resources',
];
export const DEFAULT_SYSTEM_APPS = [
  'System UI', 'Permission controller', 'Package installer',
  'Android System', 'Intent Resolver', 'Google Play services',
  'Google Services Framework', 'Files', 'Bluetooth', 'NFC Service',
];

/**
 * Whether a normalized record is an Android system intrusion.
 * @param {!Object} r Normalized record.
 * @param {!Object} opts Options (systemPackages/systemApps).
 * @return {boolean}
 */
function isSystemIntrusion(r, opts) {
  const packages = opts.systemPackages || DEFAULT_SYSTEM_PACKAGES;
  const pkg = (r.meta && typeof r.meta.package === 'string') ?
      r.meta.package : r.title;
  if (pkg && packages.includes(pkg)) return true;
  const apps = opts.systemApps || DEFAULT_SYSTEM_APPS;
  return Boolean(r.app && apps.includes(r.app));
}

/**
 * The collector's own app (agent-android, or ScreenTime Bridge before
 * it): left in the
 * foreground with the screen on and no interaction, it is not
 * use — it is the measuring instrument sitting there
 * (2026-12-19: 6min block, zero user_interaction events, ended
 * by screen timeout). Without interaction evidence it reads
 * as a home gap; with interactions it is real use and stays.
 * @param {!Object} r Normalized record.
 * @return {boolean}
 */
function isIdleSelfApp(r) {
  const pkg = r.meta && typeof r.meta.package === 'string' ?
      r.meta.package : null;
  if (pkg !== 'io.github.fialuxe.activitylog' &&
      pkg !== 'jp.mu.screentimebridge' &&
      r.app !== 'ScreenTime Bridge') return false;
  const interactions = (r.meta && r.meta.interactions) || 0;
  return interactions === 0 && r.input_active !== true ||
      (interactions === 0 && r.source === 'screentime-bridge' &&
       r.kind === 'foreground' && r.meta &&
       r.meta.sessionized_from === 'event');
}

/**
 * Parses a time given as epoch ms, epoch seconds (small numbers are
 * still treated as ms — callers must not pass seconds), or ISO string.
 * @param {*} value
 * @return {?number} Epoch ms or null.
 */
function parseTimeMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.length > 0) {
    const ms = Date.parse(value);
    return Number.isNaN(ms) ? null : ms;
  }
  return null;
}

const TRIVIAL_ACKS = new Set([
  'ok', 'okay', 'yes', 'no', 'y', 'n', 'thanks', 'thank you',
  'continue',
  'はい', 'うん', 'おけ', '了解', 'りょうかい', 'ありがとう',
  'ありがとうございます', 'お願いします', 'おねがいします',
  'やって', '続けて', 'つづけて',
]);

/**
 * Injected/system prompt heads that are not the user's request
 * (2026-12-20/22 live records: "[Subagent hand-back]..." x18 and
 * usage-limit reset notices x6 titled calendar blocks). Bracketed
 * system tags are matched by tag name only, so a real prompt like
 * "[bug] fix the login" stays substantive. Mirrors
 * is_trivial_title in claude-hooks/claude_activity_hook.py and
 * isTrivialTitle in index.js; keep all three in step.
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
 * Whether a Claude Code prompt head is trivial (slash command,
 * shell escape, bare path/URL, acknowledgement, injected system
 * notice). Title quality was enforced only at capture; historical
 * trivial titles (e.g. /exit) leaked into calendar titles
 * (POOGI 2026-12-18). Presentation filters them too, so old
 * records need no re-harvest to display cleanly. Mirrors
 * isTrivialTitle in index.js (ingest backfill).
 * @param {?string} title
 * @return {boolean}
 */
export function isTrivialTitle(title) {
  if (!title) return true;
  const line = title.trim();
  if (!line || line.startsWith('<') || line.startsWith('!')) return true;
  if (INJECTED_TITLE_RE.test(line)) return true;
  if (/^\/[A-Za-z][\w-]*(\s+\S.*)?$/.test(line)) return true;
  if (/^(?:\/|~\/|\.\/|\.\.\/|[A-Za-z]:[\\/])\S*$/.test(line)) return true;
  if (/^https?:\/\/\S+$/.test(line)) return true;
  if (/^[\w.-]+\.[A-Za-z0-9]{1,8}$/.test(line)) return true;
  const normalized = line
      .replace(/^[。.!！?？、,\s　]+|[。.!！?？、,\s　]+$/g, '')
      .toLowerCase();
  return TRIVIAL_ACKS.has(normalized) || normalized.length <= 2;
}

/**
 * Windows executables whose file name is not the name people use.
 * Agents send the raw exe name on purpose (section 3: names may arrive
 * un-normalized), so the reading name is decided here and applies to
 * stored history too. Anything unlisted just loses its ".exe".
 */
const EXE_NAMES = {
  'applicationframehost': 'Windowsアプリ',
  'chrome': 'Google Chrome',
  'cmd': 'コマンドプロンプト',
  'code': 'Visual Studio Code',
  'devenv': 'Visual Studio',
  'excel': 'Excel',
  'explorer': 'エクスプローラー',
  'firefox': 'Firefox',
  'idea64': 'IntelliJ IDEA',
  'line': 'LINE',
  'ms-teams': 'Microsoft Teams',
  'msedge': 'Microsoft Edge',
  'notepad': 'メモ帳',
  'olk': 'Outlook',
  'outlook': 'Outlook',
  'powerpnt': 'PowerPoint',
  'powershell': 'PowerShell',
  'pycharm64': 'PyCharm',
  'rider64': 'Rider',
  'slack': 'Slack',
  'studio64': 'Android Studio',
  'teams': 'Microsoft Teams',
  'windowsterminal': 'Windows Terminal',
  'winword': 'Word',
};

/** Reading name for time whose content the owner chose not to keep. */
export const EXCLUDED_LABEL = '記録除外';

/**
 * Reading name for a collector's raw app name.
 * @param {string} app
 * @return {string}
 */
export function displayAppName(app) {
  if (app === 'excluded') return EXCLUDED_LABEL;
  const exe = app.match(/^(.+)\.exe$/i);
  if (!exe) return app;
  const name = exe[1].toLowerCase();
  return Object.hasOwn(EXE_NAMES, name) ? EXE_NAMES[name] : exe[1];
}

/**
 * Normalizes one raw record, or returns null when unusable.
 * @param {!Object} r Raw record (section 3 schema).
 * @return {?Object}
 */
function normalizeRecord(r) {
  if (r === null || typeof r !== 'object') return null;
  const startMs = parseTimeMs(r.start_ms ?? r.start);
  const endMs = parseTimeMs(r.end_ms ?? r.end);
  if (startMs === null || endMs === null || endMs < startMs) return null;
  // D1 rows carry meta as a JSON string; API/test records as object.
  let meta = {};
  if (r.meta && typeof r.meta === 'object') {
    meta = r.meta;
  } else if (typeof r.meta === 'string') {
    try { meta = JSON.parse(r.meta) || {}; } catch { meta = {}; }
  }
  return {
    device: r.device ?? null,
    source: r.source ?? null,
    kind: typeof r.kind === 'string' && r.kind ? r.kind : 'foreground',
    start_ms: startMs,
    end_ms: endMs,
    app: typeof r.app === 'string' && r.app ? displayAppName(r.app) : null,
    // Trivial Claude prompt heads never reach titles/detours.
    title: typeof r.title === 'string' && r.title &&
        !(r.app === 'Claude Code' && isTrivialTitle(r.title)) ?
        r.title : null,
    domain: typeof r.domain === 'string' && r.domain ? r.domain : null,
    project: typeof r.project === 'string' && r.project ? r.project : null,
    // D1 stores booleans as 0/1/null; accept all spellings.
    input_active: r.input_active === null || r.input_active === undefined ?
        null : Boolean(r.input_active),
    passive: Boolean(r.passive),
    received_at_ms: parseTimeMs(r.received_at_ms),
    meta,
  };
}

/**
 * Identity used for same-app merging. Domain distinguishes browser
 * sites (Amazon in Chrome is not Docs in Chrome); title does not
 * (window titles change inside one work stretch).
 * @param {!Object} seg Segment or record with app/domain.
 * @return {string}
 */
function identityKey(seg) {
  return (seg.app || '') + '|' + (seg.domain || '');
}

/**
 * Union length of [start, end] intervals.
 * @param {!Array<!Array<number>>} intervals
 * @return {number}
 */
function unionMs(intervals) {
  if (intervals.length === 0) return 0;
  const sorted = [...intervals].sort((a, b) => a[0] - b[0]);
  let total = 0;
  let curStart = sorted[0][0];
  let curEnd = sorted[0][1];
  for (let i = 1; i < sorted.length; i++) {
    const [s, e] = sorted[i];
    if (s > curEnd) {
      total += curEnd - curStart;
      curStart = s;
      curEnd = e;
    } else if (e > curEnd) {
      curEnd = e;
    }
  }
  return total + (curEnd - curStart);
}

/**
 * Classifies the gap between two times from known gap markers.
 * @param {number} gapStart
 * @param {number} gapEnd
 * @param {!Array<!Object>} gapMarkers Normalized afk/idle/... records.
 * @return {string} 'sleep' | 'afk' | 'idle' | 'screen_off' | 'lock' |
 *     'unknown'. A marker covering at least half the gap names it;
 *     sleep wins over other kinds when present.
 */
function classifyGap(gapStart, gapEnd, gapMarkers) {
  if (gapEnd <= gapStart) return 'none';
  const overlapByKind = new Map();
  for (const m of gapMarkers) {
    const s = Math.max(m.start_ms, gapStart);
    const e = Math.min(m.end_ms, gapEnd);
    if (e > s) {
      overlapByKind.set(m.kind, (overlapByKind.get(m.kind) || 0) + (e - s));
    }
  }
  if ((overlapByKind.get('sleep') || 0) > 0) return 'sleep';
  let best = null;
  let bestMs = 0;
  for (const [kind, ms] of overlapByKind) {
    if (ms > bestMs) {
      best = kind;
      bestMs = ms;
    }
  }
  if (best && bestMs >= (gapEnd - gapStart) / 2) return best;
  return 'unknown';
}

/**
 * Whether a same-app merge across this gap is allowed. The distance
 * cap is mandatory in all cases (section 14 sleep-gap regression):
 * a gap longer than mergeGapMs never merges, whatever its kind.
 * @param {number} gapMs
 * @param {string} gapKind From classifyGap.
 * @param {!Object} opts
 * @return {boolean}
 */
function mergeAllowed(gapMs, gapKind, opts) {
  if (gapMs > opts.mergeGapMs) return false;
  if (gapMs <= 0) return true;
  if (gapKind === 'sleep') return false;
  // idle/afk/screen-off/lock, or unknown-but-short (cap already applied).
  return MERGEABLE_GAP_KINDS.has(gapKind) || gapKind === 'unknown';
}


/**
 * Daily-report context from meta.context (Claude Code cwd, prompt
 * heads, files), validated and capped. Legacy tools/commands in
 * stored records are dropped here and never displayed.
 * @param {!Object} meta
 * @param {number=} endMs When the record ended.
 * @return {?Object}
 */
function contextFromMeta(meta, endMs = 0) {
  const c = meta && meta.context;
  if (!c || typeof c !== 'object') return null;
  const strings = (v, cap) => Array.isArray(v) ?
      v.filter((x) => typeof x === 'string' && x).slice(0, cap) : [];
  const context = {
    cwd: typeof c.cwd === 'string' && c.cwd ? c.cwd : null,
    // Stored context from older hooks can carry injected heads
    // ("[Subagent hand-back]...", usage-limit notices); they are
    // not the user's prompts and never reach display/purpose.
    prompts: strings(c.prompts, 12)
        .filter((p) => !isTrivialTitle(p)),
    prompt_count: typeof c.prompt_count === 'number' ?
        c.prompt_count : null,
    files: strings(c.files, 20),
  };
  // What came of it: the first sentence of Claude's last reply.
  if (typeof c.result === 'string' && c.result) {
    context.result = c.result.slice(0, 80);
    context.result_ms = endMs;
  }
  return (context.cwd || context.prompts.length ||
      context.files.length || context.result) ?
      context : null;
}

/** Merges src context into dst (union of prompt/file lists). */
function mergeContext(dst, src) {
  if (!src) return dst;
  if (!dst) return src;
  if (!dst.cwd) dst.cwd = src.cwd;
  if (src.result && !(dst.result_ms > src.result_ms)) {
    dst.result = src.result;
    dst.result_ms = src.result_ms;
  }
  for (const key of ['prompts', 'files']) {
    for (const item of src[key] || []) {
      if (!dst[key].includes(item)) dst[key].push(item);
    }
  }
  dst.prompts = dst.prompts.slice(0, 12);
  dst.files = dst.files.slice(0, 20);
  dst.prompt_count = Math.max(dst.prompt_count || 0,
      src.prompt_count || 0, dst.prompts.length) || null;
  return dst;
}

/**
 * App genre (attribute, not a display category): Android
 * ApplicationInfo.category sent by the collector as meta.genre
 * (game/video/audio/social/productivity/...), normalized.
 * @param {!Object} meta
 * @return {?string}
 */
function genreFromMeta(meta) {
  const raw = meta && (meta.genre || meta.category);
  if (typeof raw !== 'string' || !raw.trim()) return null;
  return raw.trim().toLowerCase();
}

/**
 * Builds a segment (pre-block unit) from one normalized record.
 * @param {!Object} r
 * @return {!Object}
 */
function segmentFrom(r) {
  return {
    start_ms: r.start_ms,
    end_ms: r.end_ms,
    app: r.app,
    title: r.title,
    // r.titles carries extra prompt heads merged in from Claude
    // point records (see annotateClaudePoints); the record's own
    // title stays first.
    titles: (r.titles && r.titles.length) ? [...r.titles] :
      (r.title ? [r.title] : []),
    // Media-session detail layer: playing titles, shown on the
    // calendar block like the Claude Code prompt head.
    media_titles: (r.meta && r.meta.source === 'media-session' && r.title) ?
      [r.title] : [],
    media_plays: (r.meta && r.meta.source === 'media-session' && r.title) ?
      [{app: r.app, title: r.title,
        start_ms: r.start_ms, end_ms: r.end_ms}] : [],
    domain: r.domain,
    project: r.project,
    kind: r.kind,
    source: r.source,
    input_active: r.input_active,
    // Claude Code records are the detail layer whatever the source
    // (claude-hook, log-harvest): a harvested session is passive
    // work even though the collector marks input_active false, so
    // AFK trim must not drop it (2026-12-18: titled harvest
    // sessions vanished and only plain hook blocks remained).
    passive: r.passive || r.app === 'Claude Code',
    meta: r.meta,
    genre: genreFromMeta(r.meta),
    context: contextFromMeta(r.meta, r.end_ms),
    intervals: [[r.start_ms, r.end_ms]],
    flood_ms: 0,
    detours: [],
    parallel_media: [],
    pattern: null,
    action_count: ((r.meta && r.meta.interactions) || 0) +
        ((r.meta && r.meta.transitions) || 0),
    action_exception: false,
  };
}

/**
 * Active time of a segment/block: union of its own intervals plus
 * flooded (<= floodMs) heartbeat gaps. Merged idle gaps and folded
 * detours are NOT active time of the main app.
 * @param {!Object} seg
 * @return {number}
 */
function activeMs(seg) {
  return unionMs(seg.intervals) + (seg.flood_ms || 0);
}

/**
 * Whether a segment/block is a protected independent Edge stretch:
 * foreground (non-passive) Edge with at least edgeIndependentMs of
 * active time. Such blocks are not folded into, absorbed by, or
 * merged with neighbours, and detours are not folded
 * into them either, so their boundaries stay as recorded.
 * @param {!Object} seg
 * @param {!Object} opts
 * @return {boolean}
 */
function isIndependentEdge(seg, opts) {
  return Boolean(seg && !seg.passive && seg.app &&
      /^(microsoft )?edge$/i.test(seg.app.trim()) &&
      activeMs(seg) >= opts.edgeIndependentMs);
}

/**
 * Step 1: heartbeat merge. Same app+title (+domain) records whose gap
 * is <= heartbeatGapMs extend one segment; gaps <= floodMs also count
 * as active (flood). Overlapping records merge too.
 * @param {!Array<!Object>} records Normalized activity records, sorted.
 * @param {!Object} opts
 * @return {!Array<!Object>} Segments.
 */
function heartbeatMerge(records, opts) {
  const segments = [];
  for (const r of records) {
    const last = segments[segments.length - 1];
    const gap = last ? r.start_ms - last.end_ms : Infinity;
    // Input/passive state changes break the heartbeat chain, so AFK
    // trim later sees the inactive stretch as its own segment.
    const sameState =
        (last && (last.input_active === null || r.input_active === null ||
          last.input_active === r.input_active) &&
         last.passive === r.passive);
    if (last && sameState && last.app === r.app &&
        last.title === r.title &&
        last.domain === r.domain && gap <= opts.heartbeatGapMs) {
      if (gap > 0 && gap <= opts.floodMs) last.flood_ms += gap;
      last.end_ms = Math.max(last.end_ms, r.end_ms);
      last.intervals.push([r.start_ms, r.end_ms]);
      last.action_count = (last.action_count || 0) +
          ((r.meta && r.meta.interactions) || 0) +
          ((r.meta && r.meta.transitions) || 0);
      last.passive = last.passive && r.passive;
      if (r.input_active === true) last.input_active = true;
      else if (last.input_active === null) last.input_active = r.input_active;
    } else {
      segments.push(segmentFrom(r));
    }
  }
  return segments;
}

/**
 * Subtracts [cutStart, cutEnd] from a segment's intervals, returning
 * 0..n replacement segments (split when the cut is in the middle).
 * @param {!Object} seg
 * @param {number} cutStart
 * @param {number} cutEnd
 * @return {!Array<!Object>}
 */
function subtractInterval(seg, cutStart, cutEnd) {
  const kept = [];
  for (const [s, e] of seg.intervals) {
    if (e <= cutStart || s >= cutEnd) {
      kept.push([s, e]);
    } else {
      if (s < cutStart) kept.push([s, cutStart]);
      if (e > cutEnd) kept.push([cutEnd, e]);
    }
  }
  if (kept.length === 0) return [];
  // Group kept intervals that are contiguous-ish into pieces; a cut
  // that separates intervals by more than the flood window splits.
  const pieces = [];
  let current = [kept[0]];
  for (let i = 1; i < kept.length; i++) {
    if (kept[i][0] - current[current.length - 1][1] > 5_000) {
      pieces.push(current);
      current = [kept[i]];
    } else {
      current.push(kept[i]);
    }
  }
  pieces.push(current);
  return pieces.map((intervals) => ({
    ...seg,
    intervals,
    flood_ms: 0,
    detours: [],
    start_ms: intervals[0][0],
    end_ms: intervals[intervals.length - 1][1],
  }));
}

/**
 * Step 2: AFK trim (PC only). A non-passive segment that is wholly
 * input-inactive for >= afkMs is dropped entirely (retroactive: the
 * AFK stretch starts at the last input, not 5min after it). A
 * non-passive segment overlapped by an afk/idle marker of >= afkMs
 * has that span cut out. Passive segments are always kept.
 * Phone: no trim — sessions already end at screen-off.
 * @param {!Array<!Object>} segments
 * @param {!Array<!Object>} gapMarkers
 * @param {!Object} opts
 * @return {!Array<!Object>}
 */
function afkTrim(segments, gapMarkers, opts) {
  if (opts.deviceType === 'phone') return segments;
  const longAfk = gapMarkers.filter((m) =>
    (m.kind === 'afk' || m.kind === 'idle') &&
    m.end_ms - m.start_ms >= opts.afkMs);
  const out = [];
  for (let seg of segments) {
    if (!seg.passive && seg.input_active === false &&
        seg.end_ms - seg.start_ms >= opts.afkMs) {
      // meta.last_input_ms, when the agent provides it, is the exact
      // retro-trim point; otherwise the whole inactive stretch goes.
      const lastInput = seg.meta ? parseTimeMs(seg.meta.last_input_ms) : null;
      if (lastInput !== null && lastInput > seg.start_ms &&
          lastInput < seg.end_ms) {
        seg = {
          ...seg,
          end_ms: lastInput,
          intervals: seg.intervals
              .map(([s, e]) => [s, Math.min(e, lastInput)])
              .filter(([s, e]) => e > s),
        };
        if (seg.intervals.length === 0) continue;
      } else {
        continue;
      }
    }
    let pieces = [seg];
    if (!seg.passive) {
      for (const marker of longAfk) {
        pieces = pieces.flatMap((p) =>
          subtractInterval(p, marker.start_ms, marker.end_ms));
        if (pieces.length === 0) break;
      }
    }
    out.push(...pieces);
  }
  return out;
}

/**
 * Step 4a: merge adjacent same-identity segments across an allowed
 * gap (idle/afk/screen-off/unknown-short, always within the cap).
 * The merged span includes the gap; active time does not.
 * @param {!Array<!Object>} segments Sorted.
 * @param {!Array<!Object>} gapMarkers
 * @param {!Object} opts
 * @return {!Array<!Object>}
 */
function mergeSameApp(segments, gapMarkers, opts) {
  const out = [];
  for (const seg of segments) {
    const last = out[out.length - 1];
    if (last && !last.search_series && !seg.search_series &&
        !last.pattern && !seg.pattern &&
        identityKey(last) === identityKey(seg)) {
      const gapMs = seg.start_ms - last.end_ms;
      const gapKind = classifyGap(last.end_ms, seg.start_ms, gapMarkers);
      if (mergeAllowed(gapMs, gapKind, opts)) {
        if (gapMs >= 60_000) {
          (last.connected_gaps = last.connected_gaps || []).push({
            start_ms: last.end_ms, end_ms: seg.start_ms,
            kind: gapKind,
          });
        }
        last.end_ms = Math.max(last.end_ms, seg.end_ms);
        last.intervals.push(...seg.intervals);
        last.flood_ms += seg.flood_ms || 0;
        last.detours.push(...seg.detours);
        for (const t of seg.titles) {
          if (!last.titles.includes(t)) last.titles.push(t);
        }
        for (const t of seg.media_titles || []) {
          if (!last.media_titles.includes(t)) last.media_titles.push(t);
        }
        last.media_plays = [...(last.media_plays || []),
          ...(seg.media_plays || [])];
        last.context = mergeContext(last.context, seg.context);
        mergeParallelMedia(last, seg);
        last.connected_gaps = [...(last.connected_gaps || []),
          ...(seg.connected_gaps || [])];
        last.passive = last.passive && seg.passive;
        continue;
      }
    }
    out.push(seg);
  }
  return out;
}

/** Merges parallel-media notes (dedupe by app+title+start). */
function mergeParallelMedia(dst, src) {
  dst.parallel_media = dst.parallel_media || [];
  for (const item of src.parallel_media || []) {
    if (!dst.parallel_media.some((x) => x.app === item.app &&
        x.title === item.title && x.start_ms === item.start_ms)) {
      dst.parallel_media.push(item);
    }
  }
}

/**
 * Copies titles/media titles from one segment into another.
 * @param {!Object} dst
 * @param {!Object} src
 */
function mergeTitles(dst, src) {
  dst.context = mergeContext(dst.context, src.context);
  mergeParallelMedia(dst, src);
  for (const t of src.titles || []) {
    if (!dst.titles.includes(t)) dst.titles.push(t);
  }
  for (const t of src.media_titles || []) {
    if (!dst.media_titles.includes(t)) dst.media_titles.push(t);
  }
  dst.media_plays = dst.media_plays || [];
  for (const play of src.media_plays || []) {
    if (!dst.media_plays.some((x) => x.title === play.title &&
        x.start_ms === play.start_ms)) dst.media_plays.push(play);
  }
}

/**
 * Turns a folded detour segment into a detour note object.
 * @param {!Object} seg
 * @return {!Object}
 */
function detourNote(seg) {
  return {
    app: seg.app,
    domain: seg.domain,
    start_ms: seg.start_ms,
    end_ms: seg.end_ms,
    active_ms: activeMs(seg),
    // Title detail survives folding so calendar.js can rank
    // weak-but-important items (Claude prompt, media title) for
    // the event title even when another app dominates the block.
    title: (seg.media_titles || []).find((t) => t) ||
        (seg.app === 'Claude Code' ?
          (seg.titles || []).find((t) => t) : null) || null,
    detour_candidate: false,
    passive: Boolean(seg.passive),
    media_title: (seg.media_titles || []).find((t) => t) || null,
  };
}

/**
 * Short-stretch series (2026-12-18): a sequence of short
 * (< 3min each) stretches within one series is one activity
 * spilling across apps, not fragments. Series never merge with
 * each other — work communication and personal communication
 * stay separate rows even back to back. Matched by app label
 * (or search-engine domain for the search series). Overridable
 * via options.series (array of {name, apps}).
 */
export const DEFAULT_SERIES = [
  {
    name: 'search',
    apps: [
      'Google', 'Google Search', 'Search', 'Edge', 'Microsoft Edge',
      'Chrome', 'Google Chrome', 'Firefox', 'Safari', 'Brave',
      'DuckDuckGo', 'Bing', 'Yahoo', 'Opera', 'Vivaldi', 'Arc',
      'Samsung Internet',
    ],
  },
  {
    name: 'work-communication',
    apps: [
      'Slack', 'Gmail', 'Docs', 'Google Docs', 'Sheets',
      'Google Sheets', 'Slides', 'Google Slides', 'Drive',
      'Google Drive', 'Microsoft Teams', 'Teams', 'Google Chat',
      'Chatwork', 'Outlook', 'Google Calendar', 'Calendar',
    ],
  },
  {
    name: 'personal-communication',
    apps: [
      'LINE', 'Bumble', 'Messenger', 'Facebook Messenger',
      'WhatsApp', 'Telegram', 'Signal', 'Discord', 'Instagram',
      'Threads', 'X', 'Twitter',
    ],
  },
];
const SEARCH_DOMAIN =
    /(^|\.)(google\.[a-z.]+|bing\.com|duckduckgo\.com|search\.yahoo\.[a-z.]+|yahoo\.co\.jp|ecosia\.org|startpage\.com|brave\.com)$/i;

/**
 * Series name for a short foreground segment, or null when the
 * segment is long, passive, or in no series.
 * @param {!Object} seg
 * @param {!Object} opts
 * @return {?string}
 */
function shortSeriesOf(seg, opts) {
  if (seg.passive || seg.action_exception ||
      activeMs(seg) >= opts.searchSeriesMaxMs) {
    return null;
  }
  const series = opts.series || DEFAULT_SERIES;
  const app = seg.app ? seg.app.trim().toLowerCase() : null;
  for (const s of series) {
    if (app && s.apps.some((a) => a.toLowerCase() === app)) {
      return s.name;
    }
  }
  if (seg.domain && SEARCH_DOMAIN.test(seg.domain)) return 'search';
  return null;
}

/**
 * Step 4a2: merge a sequence of short same-series segments into
 * one block titled with the joined app names in order of first
 * appearance ("Google, Edge", "Slack, Gmail", "LINE, Bumble").
 * Constituents survive as detour notes so the description still
 * shows each stretch. Runs before detour folding, which would
 * otherwise scatter the fragments into neighbours. A lone short
 * stretch is untouched (ordinary detour rules apply), a long
 * (>= 3min) stretch breaks the series (intentional Edge stays
 * independent), and a different series breaks it too.
 * @param {!Array<!Object>} segments Sorted.
 * @param {!Array<!Object>} gapMarkers
 * @param {!Object} opts
 * @return {!Array<!Object>}
 */
function mergeShortSeries(segments, gapMarkers, opts) {
  const out = [];
  let i = 0;
  while (i < segments.length) {
    const series = shortSeriesOf(segments[i], opts);
    if (!series) {
      out.push(segments[i]);
      i += 1;
      continue;
    }
    const run = [segments[i]];
    const bridges = [];
    let j = i + 1;
    while (j < segments.length) {
      // A brief search/browser hop (e.g. Edge for 12s between
      // Slack and Gmail) bridges a work/personal series without
      // breaking it; work and personal never bridge each other.
      let next = j;
      if (shortSeriesOf(segments[j], opts) !== series) {
        if (series !== 'search' &&
            shortSeriesOf(segments[j], opts) === 'search' &&
            activeMs(segments[j]) < 60_000 &&
            j + 1 < segments.length &&
            shortSeriesOf(segments[j + 1], opts) === series) {
          bridges.push(segments[j]);
          next = j + 1;
        } else {
          break;
        }
      }
      const gapMs = segments[next].start_ms - run[run.length - 1].end_ms;
      const gapKind = classifyGap(
          run[run.length - 1].end_ms, segments[next].start_ms, gapMarkers);
      if (gapMs > opts.searchSeriesGapMs || gapKind === 'sleep') break;
      run.push(segments[next]);
      j = next + 1;
    }
    if (run.length < 2) {
      out.push(segments[i]);
      i += 1;
      continue;
    }
    const apps = [];
    for (const seg of run) {
      if (seg.app && !apps.includes(seg.app)) apps.push(seg.app);
    }
    const merged = {
      ...run[0],
      app: apps.join(', '),
      apps,
      series,
      // Joined title carries the meaning; a single domain/project
      // would mislabel the whole series.
      domain: null,
      project: null,
      title: null,
      start_ms: Math.min(...run.map((s) => s.start_ms)),
      end_ms: Math.max(...run.map((s) => s.end_ms)),
      intervals: run.flatMap((s) => s.intervals),
      flood_ms: run.reduce((sum, s) => sum + (s.flood_ms || 0), 0),
      titles: [],
      media_titles: [],
      media_plays: [],
      detours: [],
      passive: false,
      search_series: true,
    };
    for (const seg of run) {
      merged.detours.push(detourNote(seg), ...seg.detours);
      mergeTitles(merged, seg);
    }
    for (const seg of bridges) {
      merged.detours.push(detourNote(seg), ...seg.detours);
      merged.end_ms = Math.max(merged.end_ms, seg.end_ms);
    }
    merged.detours.sort((a, b) => a.start_ms - b.start_ms);
    out.push(merged);
    i = j;
  }
  return out;
}


/**
 * Short communication exception (2026-12-19): duration alone
 * undervalues messaging — a LINE exchange is done in ~30s.
 * A short (<3min, >=10s) foreground segment of a messaging
 * app (work/personal series) with enough actions is kept as
 * its own block instead of folding into a neighbour or falling
 * under the phone threshold. Actions = user-interaction +
 * notification-seen + in-app transitions (sessionizeEvents),
 * plus heartbeat fragments as a proxy for legacy records
 * (rapid unlock-reply-lock shows as many short fragments).
 * @param {!Array<!Object>} segments
 * @param {!Object} opts
 * @return {!Array<!Object>} Same segments, marked in place.
 */
function markShortCommunication(segments, opts) {
  if (opts.deviceType !== 'phone') return segments;
  for (const seg of segments) {
    if (seg.passive || !seg.app) continue;
    // Messaging apps only: Drive/Docs/Gmail fragments are
    // document work, not a short exchange.
    if (!/^(line|slack|bumble|messenger|facebook messenger|whatsapp|telegram|signal|discord|instagram|threads|microsoft teams|teams|chatwork|google chat)$/i
        .test(seg.app.trim())) continue;
    const active = activeMs(seg);
    if (active < opts.shortCommMinMs ||
        active >= (opts.minPhoneBlockMs ?? 3 * 60_000)) continue;
    const actions = (seg.action_count || 0) +
        Math.max(0, (seg.intervals || []).length - 1);
    seg.action_count = actions;
    const density = actions / (active / 60_000);
    if (actions >= opts.shortCommActionMin ||
        (actions >= 3 && density >= opts.shortCommDensityPerMin)) {
      seg.action_exception = true;
    }
  }
  return segments;
}

/**
 * Parallel passive media (2026-12-19): a media-session segment
 * (video/audio playing) overlapping a DIFFERENT foreground app
 * is parallel playback — e.g. foreground Muse while an Edge
 * video plays in the background. Folding it in as a detour made
 * the calendar title "Muse: <video title>", as if Muse were
 * the video. Instead the media note attaches to the foreground
 * segment as parallel_media (exact overlap range kept), the
 * media segment leaves the main thread, and calendar.js marks
 * title/description as 並行再生. Media whose own app is
 * foreground (watching in Edge) stays an ordinary block.
 * Generalized: any passive segment mostly inside a foreground
 * segment is parallel detail; media gets the explicit note,
 * other passive detail keeps flowing to detour/timeline notes
 * flagged passive (rendered （並行）).
 * @param {!Array<!Object>} segments Sorted.
 * @param {!Object} opts
 * @return {!Array<!Object>}
 */
function attachParallelMedia(segments, opts) {
  const foreground = segments.filter((s) => !s.passive && s.app);
  const out = [];
  for (const seg of segments) {
    const mediaTitle = (seg.media_titles || []).find((t) => t);
    if (!seg.passive || !mediaTitle) {
      out.push(seg);
      continue;
    }
    let best = null;
    let bestOverlap = 0;
    for (const fg of foreground) {
      if (fg.app === seg.app) continue;
      const overlap = Math.min(fg.end_ms, seg.end_ms) -
          Math.max(fg.start_ms, seg.start_ms);
      if (overlap > bestOverlap) {
        bestOverlap = overlap;
        best = fg;
      }
    }
    const span = seg.end_ms - seg.start_ms;
    if (best && bestOverlap >= Math.min(span, 30_000) &&
        bestOverlap >= span * 0.5) {
      best.parallel_media = best.parallel_media || [];
      best.parallel_media.push({
        app: seg.app,
        title: mediaTitle,
        start_ms: Math.max(best.start_ms, seg.start_ms),
        end_ms: Math.min(best.end_ms, seg.end_ms),
        overlap_ms: bestOverlap,
        // Short parallel clips are description detail only; a
        // 12s clip must not hijack a 20min block's title.
        in_title: bestOverlap >= opts.parallelMediaTitleMinMs,
      });
      continue; // Leaves the main thread; note carries it.
    }
    out.push(seg);
  }
  return out;
}

/**
 * Whether two apps belong to the same short-stretch series
 * (search/work/personal): those sequences already merge into a
 * joined-title series block, so round-trip detection leaves
 * them alone.
 * @param {string} a
 * @param {string} b
 * @param {!Object} opts
 * @return {boolean}
 */
function seriesNameOfApp(app, opts) {
  const series = opts.series || DEFAULT_SERIES;
  const found = series.find((s) =>
    s.apps.some((x) => x.toLowerCase() === app.toLowerCase()));
  return found ? found.name : null;
}

function sameSeriesPair(a, b, opts) {
  const nameA = seriesNameOfApp(a, opts);
  const nameB = seriesNameOfApp(b, opts);
  if (nameA && nameA === nameB) return true;
  // Work and personal communication never merge (2026-12-18:
  // Slack and LINE are different purposes), round-trips included.
  const pair = new Set([nameA, nameB]);
  return pair.has('work-communication') &&
      pair.has('personal-communication');
}

/**
 * Round-trip episodes (2026-12-19): rapid A-B-A / A-B-A-B
 * alternation between exactly two foreground apps (e.g.
 * Muse ⇄ Calendar checking while talking) is one episode,
 * split from its surroundings and titled "A ⇄ B" with the
 * switch count, instead of B folding invisibly into A.
 * Criteria keep ordinary detours out: every segment short
 * (<= roundTripSegmentMaxMs), gaps rapid (<= roundTripGapMs),
 * whole episode within roundTripSpanMaxMs, at least 3 segments
 * (2 switches), total active >= 2min. Same-series pairs are
 * series blocks, not round-trips. Constituents survive as
 * timeline detour notes in chronological order.
 * @param {!Array<!Object>} segments Sorted.
 * @param {!Object} opts
 * @return {!Array<!Object>}
 */
function detectRoundTrips(segments, opts) {
  const eligible = (seg) => Boolean(seg && !seg.passive && seg.app &&
      !seg.search_series && !seg.pattern && !seg.action_exception &&
      activeMs(seg) >= 3_000 &&
      !/^(settings|files by google)$/i.test(seg.app.trim()) &&
      seg.end_ms - seg.start_ms <= opts.roundTripSegmentMaxMs &&
      !(seg.media_titles || []).length);
  const out = [];
  let i = 0;
  while (i < segments.length) {
    if (!eligible(segments[i])) {
      out.push(segments[i]);
      i += 1;
      continue;
    }
    const apps = [segments[i].app];
    let j = i;
    while (j + 1 < segments.length && eligible(segments[j + 1])) {
      const next = segments[j + 1];
      if (next.app === segments[j].app) break;
      if (!apps.includes(next.app)) {
        if (apps.length >= 2) break;
        if (sameSeriesPair(apps[0], next.app, opts)) break;
        apps.push(next.app);
      }
      if (next.start_ms - segments[j].end_ms > opts.roundTripGapMs) {
        break;
      }
      if (next.end_ms - segments[i].start_ms >
          opts.roundTripSpanMaxMs) break;
      j += 1;
    }
    const run = segments.slice(i, j + 1);
    const totalActive = run.reduce((sum, s) => sum + activeMs(s), 0);
    const singleReturn = run.length === 3 &&
        activeMs(run[1]) <= 60_000 &&
        run[2].end_ms - run[0].start_ms <= 10 * 60_000;
    if (apps.length !== 2 || totalActive < 2 * 60_000 ||
        (run.length < 4 && !singleReturn)) {
      out.push(segments[i]);
      i += 1;
      continue;
    }
    const [a, b] = apps;
    const episode = {
      ...run[0],
      app: `${a} ⇄ ${b}`,
      apps: [a, b],
      domain: null,
      project: null,
      title: null,
      titles: [],
      media_titles: [],
      start_ms: run[0].start_ms,
      end_ms: Math.max(...run.map((s) => s.end_ms)),
      intervals: run.flatMap((s) => s.intervals),
      flood_ms: run.reduce((sum, s) => sum + (s.flood_ms || 0), 0),
      detours: [],
      parallel_media: [],
      passive: false,
      pattern: {
        type: 'round-trip',
        apps: [a, b],
        switches: run.length - 1,
        counts: {
          [a]: run.filter((s) => s.app === a).length,
          [b]: run.filter((s) => s.app === b).length,
        },
      },
    };
    for (const seg of run) {
      episode.detours.push(detourNote(seg), ...seg.detours);
      mergeTitles(episode, seg);
      // Media titles of constituents stay parallel notes, never
      // the episode's own title.
      episode.media_titles = [];
    }
    episode.detours.sort((x, y) => x.start_ms - y.start_ms);
    out.push(episode);
    i = j + 1;
  }
  return out;
}

/**
 * Step 4b: detour folding. A-B-A with B < detourMaxMs folds B into
 * the A block as a note (A-to-A distance within the merge cap).
 * Remaining short blocks fold into the previous block when within
 * the cap, else into the next block when within the cap, else they
 * stand alone. The cap is what keeps a short block after a sleep
 * gap from stretching the pre-sleep block (section 14 regression).
 * @param {!Array<!Object>} segments Sorted, classified.
 * @param {!Array<!Object>} gapMarkers
 * @param {!Object} opts
 * @return {!Array<!Object>} Blocks (segments with detours).
 */
function foldDetours(segments, gapMarkers, opts) {
  // A-B-A first.
  const aba = [];
  let i = 0;
  while (i < segments.length) {
    const cur = segments[i];
    const mid = segments[i + 1];
    const next = segments[i + 2];
    if (mid && next && !cur.search_series && !mid.search_series &&
        !cur.pattern && !mid.pattern && !next.pattern &&
        !mid.action_exception &&
        !next.search_series &&
        !isIndependentEdge(cur, opts) &&
        identityKey(next) === identityKey(cur) &&
        mid.end_ms - mid.start_ms < opts.detourMaxMs &&
        mergeAllowed(next.start_ms - cur.end_ms,
            classifyGap(cur.end_ms, next.start_ms, gapMarkers), opts)) {
      cur.end_ms = Math.max(cur.end_ms, next.end_ms);
      cur.intervals.push(...next.intervals);
      cur.flood_ms += next.flood_ms || 0;
      cur.detours.push(detourNote(mid), ...next.detours);
      for (const t of next.titles) {
        if (!cur.titles.includes(t)) cur.titles.push(t);
      }
      for (const t of next.media_titles || []) {
        if (!cur.media_titles.includes(t)) cur.media_titles.push(t);
      }
      cur.context = mergeContext(cur.context, next.context);
      mergeParallelMedia(cur, mid);
      mergeParallelMedia(cur, next);
      aba.push(cur);
      i += 3;
    } else {
      aba.push(cur);
      i += 1;
    }
  }
  // Remaining short blocks fold into a neighbour, distance-capped.
  const out = [];
  for (let j = 0; j < aba.length; j++) {
    const block = aba[j];
    // A merged search series is one activity row even when its
    // total span is short; do not fold it into a neighbour.
    const isShort = !block.search_series && !block.pattern &&
        !block.action_exception &&
        block.end_ms - block.start_ms < opts.detourMaxMs;
    const prev = out[out.length - 1];
    if (isShort && prev && !prev.search_series && !prev.pattern &&
        !isIndependentEdge(prev, opts) &&
        mergeAllowed(block.start_ms - prev.end_ms,
            classifyGap(prev.end_ms, block.start_ms, gapMarkers), opts)) {
      prev.detours.push(detourNote(block), ...block.detours);
      if (prev.app === 'Claude Code') mergeTitles(prev, block);
      prev.end_ms = Math.max(prev.end_ms, block.end_ms);
      continue;
    }
    const next = aba[j + 1];
    // Fold into the next block when there is no previous block, or
    // the previous block is beyond the distance cap (e.g. a short
    // block right after waking folds into the morning block, never
    // across the sleep gap into last night's block).
    if (isShort && next && !next.search_series && !next.pattern &&
        !isIndependentEdge(next, opts) &&
        next.end_ms - next.start_ms >= opts.detourMaxMs &&
        mergeAllowed(next.start_ms - block.end_ms,
            classifyGap(block.end_ms, next.start_ms, gapMarkers), opts)) {
      next.detours.unshift(detourNote(block), ...block.detours);
      if (next.app === 'Claude Code') mergeTitles(next, block);
      next.start_ms = Math.min(next.start_ms, block.start_ms);
      continue;
    }
    if (prev && identityKey(prev) === identityKey(block) &&
        mergeAllowed(block.start_ms - prev.end_ms,
            classifyGap(prev.end_ms, block.start_ms, gapMarkers), opts)) {
      prev.end_ms = Math.max(prev.end_ms, block.end_ms);
      prev.intervals.push(...block.intervals);
      prev.flood_ms += block.flood_ms || 0;
      prev.detours.push(...block.detours);
      mergeTitles(prev, block);
      continue;
    }
    out.push(block);
  }
  return out;
}



/**
 * Connectable adjacent blocks (2026-12-19): same app, a
 * round-trip and one of its apps, or same cluster, separated
 * by a small gap (<=5min, never sleep) merge into one block
 * instead of fragments. The gap reason is kept in
 * connected_gaps for the calendar description. Guards: an
 * independent Edge stretch, a media-title block, or Claude
 * Code in a different project does not merge across apps.
 * @param {!Array<!Object>} segments Sorted.
 * @param {!Array<!Object>} gapMarkers
 * @param {!Object} opts
 * @param {!Array<!Object>} activity For short-use gap reasons.
 * @return {!Array<!Object>}
 */
function mergeConnectable(segments, gapMarkers, opts, activity = []) {
  const out = [];
  const appsOf = (seg) => seg.pattern ? seg.pattern.apps :
      (seg.apps || [seg.app]);
  for (const seg of segments) {
    const last = out[out.length - 1];
    if (!last) { out.push(seg); continue; }
    const gapMs = seg.start_ms - last.end_ms;
    const gapKind = classifyGap(last.end_ms, seg.start_ms, gapMarkers);
    const sameApp = identityKey(last) === identityKey(seg);
    const patternLinked = appsOf(last).some((a) =>
      appsOf(seg).includes(a)) && (last.pattern || seg.pattern);
    // Same cluster alone merges only fragments: two substantial
    // per-item blocks stay separate (2026-12-19 per-item rule).
    const sameCluster = clusterFor(last) !== 'Other' &&
        clusterFor(last) === clusterFor(seg) &&
        gapMs <= 2 * 60_000 &&
        Math.min(activeMs(last), activeMs(seg)) < 3 * 60_000;
    const claudeProjectChange = last.app === 'Claude Code' &&
        seg.app === 'Claude Code' && last.project && seg.project &&
        last.project !== seg.project;
    const connectable = gapMs <= (opts.connectGapMs ?? 5 * 60_000) &&
        gapKind !== 'sleep' && !claudeProjectChange &&
        (sameApp || patternLinked || sameCluster) &&
        (sameApp || !(isIndependentEdge(last, opts) ||
          isIndependentEdge(seg, opts))) &&
        (sameApp || !((last.media_titles || []).length ||
          (seg.media_titles || []).length));
    if (!connectable) { out.push(seg); continue; }
    if (gapMs >= 60_000) {
      let kind = gapKind;
      if (kind === 'unknown' && activity.some((r) =>
        r.start_ms < seg.start_ms && r.end_ms > last.end_ms)) {
        kind = 'short_use';
      }
      (last.connected_gaps = last.connected_gaps || []).push({
        start_ms: last.end_ms, end_ms: seg.start_ms, kind,
      });
    }
    const keepPattern = last.pattern || seg.pattern;
    if (!sameApp && !keepPattern) {
      // Joined-apps title; constituents become timeline notes.
      if (!last.apps) last.detours.push(detourNote(last));
      const apps = [...(last.apps || [last.app])];
      for (const a of seg.apps || [seg.app]) {
        if (!apps.includes(a)) apps.push(a);
      }
      last.apps = apps;
      last.app = apps.join(', ');
      last.domain = null;
      last.project = null;
      last.detours.push(detourNote(seg), ...seg.detours);
    } else {
      if (keepPattern && !last.pattern) {
        last.app = seg.app;
        last.pattern = seg.pattern;
      } else if (last.pattern && seg.pattern) {
        last.pattern = {...last.pattern,
          switches: (last.pattern.switches || 0) +
              (seg.pattern.switches || 0)};
      }
      last.detours.push(...seg.detours);
    }
    last.end_ms = Math.max(last.end_ms, seg.end_ms);
    last.intervals.push(...seg.intervals);
    last.flood_ms = (last.flood_ms || 0) + (seg.flood_ms || 0);
    last.action_count = (last.action_count || 0) +
        (seg.action_count || 0);
    last.action_exception = Boolean(
        last.action_exception || seg.action_exception);
    last.passive = last.passive && seg.passive;
    last.context = mergeContext(last.context, seg.context);
    mergeTitles(last, seg);
    last.connected_gaps = [...(last.connected_gaps || []),
      ...(seg.connected_gaps || [])];
  }
  return out;
}

/**
 * Steps 5-6: session/sphere boundaries and detour-candidate flags,
 * applied in place on the final block list.
 * @param {!Array<!Object>} blocks Sorted final blocks.
 * @param {!Array<!Object>} gapMarkers
 * @param {!Object} opts
 */
function annotateBlocks(blocks, gapMarkers, opts, activity = []) {
  let sessionIndex = 0;
  let sphereIndex = 0;
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    const prev = blocks[i - 1];
    // First block: gap from the day window start, so a long
    // morning blank is labelled too (2026-12-19 gap reasons).
    const gapStart = prev ? prev.end_ms :
      (opts.windowStartMs ?? null);
    const gapMs = gapStart !== null && gapStart !== undefined ?
        Math.max(0, block.start_ms - gapStart) : null;
    block.gap_before_ms = gapMs;
    block.gap_before_kind = gapMs ?
        classifyGap(gapStart, block.start_ms, gapMarkers) : null;
    // Activity strictly inside the gap = short use below the
    // block threshold. A screen-off-dominated gap containing
    // such use must say so: labelling 2026-12-18 17:02-19:27
    // purely 画面OFF hid the 18:36/18:41/19:20 short uses.
    // Require >=10s total: a 0.5s system blip inside an
    // overnight lock (2026-12-18 01:49-12:09) is not short use.
    const shortUseMs = gapMs ? activity
        .filter((r) => r.start_ms >= gapStart &&
            r.end_ms <= block.start_ms && r.end_ms > r.start_ms)
        .reduce((sum, r) => sum + (r.end_ms - r.start_ms), 0) : 0;
    const shortUseInside = shortUseMs >= 10_000;
    if (shortUseInside && block.gap_before_kind === 'unknown') {
      block.gap_before_kind = 'short_use';
    } else if (shortUseInside &&
        ['screen_off', 'lock', 'sleep'].includes(
            block.gap_before_kind)) {
      block.gap_before_kind = `${block.gap_before_kind}_short_use`;
    }
    block.is_session_start = !prev || gapMs > opts.sessionGapMs;
    block.is_sphere_start = !prev || gapMs > opts.sphereGapMs;
    if (prev && block.is_session_start) sessionIndex++;
    if (prev && block.is_sphere_start) sphereIndex++;
    block.session_index = sessionIndex;
    block.sphere_index = sphereIndex;
    block.detour_candidate = false;
  }
  // A-B-A with B independent (>= detourMaxMs): detour candidate.
  for (let i = 1; i + 1 < blocks.length; i++) {
    const a = blocks[i - 1];
    const b = blocks[i];
    const a2 = blocks[i + 1];
    if (identityKey(a) === identityKey(a2) &&
        identityKey(a) !== identityKey(b)) {
      b.detour_candidate = true;
    }
  }
}

/**
 * Overlapping blocks: the dominant app wins. When two blocks
 * overlap by at least half the weaker block's span, the one with
 * more active time (foreground beats passive on a tie) stays as
 * the calendar block and the weaker becomes a detour note in its
 * description, so parallel detail is not lost. Protected Edge
 * stretches are never the weaker side.
 * @param {!Array<!Object>} blocks Sorted blocks.
 * @param {!Object} opts
 * @return {!Array<!Object>}
 */
function resolveDominant(blocks, opts) {
  const strength = (b) => activeMs(b) * 2 + (b.passive ? 0 : 1);
  const out = [];
  for (const block of blocks) {
    let absorbed = false;
    for (const kept of out) {
      const overlap = Math.min(kept.end_ms, block.end_ms) -
          Math.max(kept.start_ms, block.start_ms);
      if (overlap <= 0) continue;
      const weakerSpan = Math.min(
          kept.end_ms - kept.start_ms, block.end_ms - block.start_ms);
      // Coherence: a passive/background block mostly inside a
      // main-thread block is description, not a competing block.
      const passiveInside = block.passive && !kept.passive &&
          overlap >= (block.end_ms - block.start_ms) * 0.8;
      if (overlap < weakerSpan / 2 && !passiveInside) continue;
      if (strength(block) > strength(kept) && !kept.search_series &&
          !kept.pattern &&
          !isIndependentEdge(kept, opts)) {
        block.detours.push(detourNote(kept), ...kept.detours);
        mergeTitles(block, kept);
        out.splice(out.indexOf(kept), 1, block);
      } else if (!block.search_series && !block.pattern &&
          !block.action_exception &&
          !isIndependentEdge(block, opts)) {
        kept.detours.push(detourNote(block), ...block.detours);
        mergeTitles(kept, block);
      } else {
        continue;
      }
      absorbed = true;
      break;
    }
    if (!absorbed) out.push(block);
  }
  return out.sort((a, b) => a.start_ms - b.start_ms);
}

/**
 * Rapid app swapping (Slack/LINE alternating) must not produce
 * overlapping parallel events: foreground blocks keep separate
 * titles (different purposes never merge), but spans are trimmed
 * to actual foreground so each block ends where the next begins.
 * Passive/detail blocks may overlap; they are not the main thread.
 * @param {!Array<!Object>} blocks Sorted.
 * @return {!Array<!Object>}
 */
function trimForegroundOverlaps(blocks) {
  const sorted = [...blocks].sort((a, b) => a.start_ms - b.start_ms);
  const out = [];
  for (const block of sorted) {
    if (!block.passive) {
      for (let i = out.length - 1; i >= 0; i--) {
        const prev = out[i];
        if (prev.passive || prev.end_ms <= block.start_ms) continue;
        // Trim the earlier span to where this foreground begins;
        // its intervals/active time stay as recorded.
        prev.end_ms = block.start_ms;
        if (prev.end_ms - prev.start_ms < 10_000) {
          block.detours.unshift(detourNote(prev), ...prev.detours);
          out.splice(i, 1);
        }
      }
    }
    out.push(block);
  }
  return out.sort((a, b) => a.start_ms - b.start_ms);
}

/**
 * Smartphone single line (2026-12-18): phone events form ONE
 * sequential column separated by application, never parallel
 * overlapping columns. PC keeps parallel detail blocks. When
 * phone blocks overlap or swap rapidly, the dominant/important
 * one owns the slice; the other becomes a timeline detour in
 * its description. Spans trim to the next block's start.
 * @param {!Array<!Object>} blocks Sorted.
 * @param {!Object} opts
 * @return {!Array<!Object>} Non-overlapping, sorted.
 */
function singleLinePhone(blocks, opts) {
  const importance = (b) =>
    ((b.media_titles || []).length ? 4 : 0) +
    ((b.titles || []).length ? 2 : 0) +
    (isIndependentEdge(b, opts) ? 3 : 0) + (b.pattern ? 3 : 0) +
    (b.action_exception ? 3 : 0) +
    (b.passive ? 0 : 1);
  const strength = (b) => importance(b) * 3600_000 + activeMs(b);
  const sorted = [...blocks].sort((a, b) =>
    a.start_ms - b.start_ms || strength(b) - strength(a));
  const out = [];
  for (const block of sorted) {
    let cur = block;
    while (out.length) {
      const prev = out[out.length - 1];
      if (cur.start_ms >= prev.end_ms) break;
      // Overlap: later intentional foreground trims the earlier
      // span; otherwise weaker folds into stronger as detour.
      if (!cur.passive && cur.start_ms > prev.start_ms &&
          strength(cur) >= strength(prev) * 0.5) {
        prev.end_ms = cur.start_ms;
        if (prev.end_ms - prev.start_ms < 10_000) {
          cur.detours.unshift(detourNote(prev), ...prev.detours);
          mergeTitles(cur, prev);
          out.pop();
          continue;
        }
        break;
      }
      if (strength(cur) > strength(prev)) {
        cur.detours.unshift(detourNote(prev), ...prev.detours);
        mergeTitles(cur, prev);
        cur.start_ms = Math.min(cur.start_ms, prev.start_ms);
        out.pop();
        continue;
      }
      prev.detours.push(detourNote(cur), ...cur.detours);
      mergeTitles(prev, cur);
      cur = null;
      break;
    }
    if (cur) out.push(cur);
  }
  // Final trim: no span crosses the next block's start.
  for (let i = 0; i + 1 < out.length; i++) {
    if (out[i].end_ms > out[i + 1].start_ms) {
      out[i].end_ms = out[i + 1].start_ms;
    }
  }
  return out.filter((b) => b.end_ms - b.start_ms >= 10_000 ||
      (b.media_titles || []).length || (b.titles || []).length);
}

/**
 * Chronological mini-timeline of a block's constituents
 * (2026-12-18): main-app stretches interleaved with folded
 * detours in time order, so the description reads as what
 * happened when instead of an aggregated app list. Series
 * blocks already carry every constituent as a detour note, so
 * their timeline is the detours alone (main intervals would
 * duplicate them). Empty when nothing was folded in.
 * @param {!Object} seg
 * @return {!Array<!Object>}
 */
function timelineFor(seg) {
  const detours = [...(seg.detours || [])]
      .sort((a, b) => (a.start_ms ?? 0) - (b.start_ms ?? 0));
  if (!detours.length) return [];
  const entries = detours.map((d) => ({
    app: d.domain || d.app || '不明',
    title: d.title || null,
    start_ms: d.start_ms ?? null,
    end_ms: d.end_ms ?? null,
    active_ms: d.active_ms,
    detour: true,
    detour_candidate: Boolean(d.detour_candidate),
    parallel: Boolean(d.passive),
  }));
  if (!seg.apps) {
    // Main-app stretches: own intervals with detour spans cut
    // out, adjacent pieces merged across short gaps.
    let pieces = (seg.intervals || []).map(([s, e]) => [s, e]);
    for (const d of detours) {
      if (d.start_ms == null || d.end_ms == null) continue;
      const next = [];
      for (const [s, e] of pieces) {
        if (e <= d.start_ms || s >= d.end_ms) {
          next.push([s, e]);
        } else {
          if (s < d.start_ms) next.push([s, d.start_ms]);
          if (e > d.end_ms) next.push([d.end_ms, e]);
        }
      }
      pieces = next;
    }
    pieces.sort((a, b) => a[0] - b[0]);
    const merged = [];
    for (const [s, e] of pieces) {
      const last = merged[merged.length - 1];
      if (last && s - last.end_ms <= 60_000 &&
          !detours.some((d) => d.start_ms >= last.end_ms &&
              d.start_ms < s)) {
        last.end_ms = Math.max(last.end_ms, e);
        last.active_ms += e - s;
      } else {
        merged.push({start_ms: s, end_ms: e, active_ms: e - s});
      }
    }
    for (const piece of merged) {
      if (piece.active_ms < 10_000) continue;
      entries.push({
        app: seg.domain || seg.app || '不明',
        title: null,
        start_ms: piece.start_ms,
        end_ms: piece.end_ms,
        active_ms: piece.active_ms,
        detour: false,
        detour_candidate: false,
      });
    }
  }
  entries.sort((a, b) => (a.start_ms ?? 0) - (b.start_ms ?? 0) ||
      (a.detour === b.detour ? 0 : a.detour ? 1 : -1));
  // Merge consecutive entries of the same app across short gaps.
  const out = [];
  for (const entry of entries) {
    const last = out[out.length - 1];
    if (last && last.app === entry.app && !entry.title &&
        entry.start_ms != null && last.end_ms != null &&
        entry.start_ms - last.end_ms <= 60_000) {
      last.end_ms = Math.max(last.end_ms, entry.end_ms ?? entry.start_ms);
      last.active_ms += entry.active_ms;
    } else {
      out.push({...entry});
    }
  }
  return out.slice(0, 60);
}



/**
 * Four display clusters (2026-12-19, the owner): Internet Browsing,
 * Social・Work, Personal (LINE/Bumble...), Economy. Cluster is a
 * colour/attribute only — blocks stay per-item (per app), titles
 * stay app names. Simulation on 2026-12-17/18 vs 15-minute
 * dominant slices: similar counts, but slices cut at clock
 * boundaries and hide short important items; per-item >=3min
 * with cluster colour keeps real boundaries and titles.
 */
export const CLUSTERS = [
  ['Economy', /mercari|amazon|paypay|bank|money|rakuten|shopping|wallet|finance|証券|銀行|メルカリ/i],
  ['Personal', /\bline\b|bumble|messenger|instagram|whatsapp|telegram|勉強より|game|ゲーム|spotify|youtube|netflix|twitch/i],
  ['Social・Work', /slack|gmail|docs|drive|calendar|discord|teams|zoom|muse|claude|notion|outlook|mail|カレンダー/i],
  ['Internet Browsing', /edge|chrome|google|firefox|browser|search|safari/i],
];
export function clusterFor(seg) {
  const name = [...(seg.apps || []), seg.app, seg.domain]
      .filter(Boolean).join(' ');
  for (const [cluster, pattern] of CLUSTERS) {
    if (pattern.test(name)) return cluster;
  }
  return 'Other';
}

const GENRE_HEURISTICS = [
  [/youtube|netflix|prime video|twitch|hulu|disney|動画/i, 'video'],
  [/勉強より|game|ゲーム/i, 'game'],
  [/slack|line|discord|teams|messenger|whatsapp|telegram|gmail|mail/i,
    'social'],
  [/calendar|clock|docs|drive|sheets|slides|notion|keep|メモ/i,
    'productivity'],
  [/spotify|music|podcast/i, 'audio'],
];

/**
 * Genre of a segment/block: collector-sent attribute first, then
 * a small app-name heuristic for records from before genre
 * capture (v2.3). Attribute only; never a display category.
 * @param {!Object} seg
 * @return {?string}
 */
export function genreFor(seg) {
  if (seg.genre) return seg.genre;
  const name = seg.app || '';
  for (const [pattern, genre] of GENRE_HEURISTICS) {
    if (pattern.test(name)) return genre;
  }
  if ((seg.media_titles || []).length) return 'video';
  return null;
}

/**
 * Final block shape (JSON-serializable; stored in D1 blocks table).
 * @param {!Object} seg
 * @return {!Object}
 */
function toBlock(seg) {
  const active = activeMs(seg);
  const detourMs = seg.detours.reduce((sum, d) => sum + d.active_ms, 0);
  return {
    app: seg.app,
    apps: seg.apps || null,
    title: seg.title,
    titles: seg.titles.slice(0, 20),
    media_titles: (seg.media_titles || []).slice(0, 20),
    media_plays: [...(seg.media_plays || [])]
        .sort((a, b) => a.start_ms - b.start_ms).slice(0, 20),
    domain: seg.domain,
    project: seg.project,
    start_ms: seg.start_ms,
    end_ms: seg.end_ms,
    start: new Date(seg.start_ms).toISOString(),
    end: new Date(seg.end_ms).toISOString(),
    span_ms: seg.end_ms - seg.start_ms,
    active_ms: active,
    passive: Boolean(seg.passive),
    detour_ms: detourMs,
    detours: [...seg.detours].sort(
        (a, b) => (a.start_ms ?? 0) - (b.start_ms ?? 0)),
    timeline: timelineFor(seg),
    context: seg.context || null,
    gap_before_ms: seg.gap_before_ms ?? null,
    gap_before_kind: seg.gap_before_kind ?? null,
    session_index: seg.session_index ?? 0,
    sphere_index: seg.sphere_index ?? 0,
    is_session_start: Boolean(seg.is_session_start),
    is_sphere_start: Boolean(seg.is_sphere_start),
    detour_candidate: Boolean(seg.detour_candidate),
    pattern: seg.pattern || null,
    connected_gaps: seg.connected_gaps || [],
    parallel_media: seg.parallel_media || [],
    action_count: seg.action_count || 0,
    action_exception: Boolean(seg.action_exception),
    cluster: clusterFor(seg),
    genre: seg.genre || genreFor(seg),
  };
}

/**
 * Pairs the phone's place events into journeys and stays (source
 * 'place': kind 'event', title = place name, meta {event_type:
 * 'place_leave' | 'place_arrive', home, transport}). Leaving opens a
 * journey, 外出中 until the phone settles somewhere; arriving makes it
 * 移動. Time at home is the normal state and forms no block. No
 * coordinates ever arrive.
 * @param {!Array<!Object>} events Sorted; may start before the window.
 * @param {number} windowStartMs
 * @param {number} windowEndMs
 * @return {!Array<!Object>} Blocks inside the window.
 */
function placeBlocks(events, windowStartMs, windowEndMs) {
  const found = [];
  const add = (startMs, endMs, title, place) => {
    const start = Math.max(startMs, windowStartMs);
    const end = Math.min(endMs, windowEndMs);
    if (end - start < 60_000) return;
    found.push({
      app: place.state === 'move' ? '移動' : '滞在', title,
      start_ms: start, end_ms: end, span_ms: end - start,
      active_ms: end - start, place, cluster: 'Other',
    });
  };
  // What the last event left open: a journey or a stay.
  let open = null;
  for (const event of events) {
    const at = event.start_ms;
    const name = event.title || '名前のない場所';
    // 家 is what the app names the home, also when it was set later.
    const home = Boolean(event.meta.home) || name === '家';
    const type = event.meta.event_type;
    if (type === 'place_leave') {
      // Before the first event nothing says since when; the leave itself
      // says the person was there.
      const since = open?.state === 'stay' ? open.at_ms : windowStartMs;
      if (!home && open?.state !== 'move') {
        add(since, at, name, {state: 'stay',
          arrive_ms: open ? open.at_ms : null, leave_ms: at});
      }
      open = {state: 'move', at_ms: at, name, home};
    } else if (type === 'place_arrive') {
      if (open?.state === 'move') {
        const round = open.name === name;
        add(open.at_ms, at, round ? '外出' : `${open.name} → ${name}`, {
          state: 'move', from: open.name, to: name, from_home: open.home,
          to_home: home, leave_ms: open.at_ms, arrive_ms: at,
          ...(event.meta.transport ?
            {transport: String(event.meta.transport).slice(0, 60)} : {}),
        });
      }
      open = {state: 'stay', at_ms: at, name, home};
    }
  }
  if (open?.state === 'move' && open.at_ms >= windowStartMs) {
    // As with home-presence: never carried into a new day unconfirmed.
    add(open.at_ms, windowEndMs, '外出中', {state: 'move',
      from: open.name, to: null, from_home: open.home,
      leave_ms: open.at_ms, arrive_ms: null});
  } else if (open?.state === 'stay' && !open.home) {
    add(open.at_ms, windowEndMs, open.name, {state: 'stay',
      arrive_ms: open.at_ms, leave_ms: null});
  }
  return found;
}

/**
 * Whether a block states where the person was (外出中, 予定場所 · 離席)
 * rather than what they were using. Its length is not device use.
 * @param {!Object} block
 * @return {boolean}
 */
export function isPresenceBlock(block) {
  return Boolean(block.home_events || block.calendar_presence ||
      block.place);
}

/**
 * Coverage metric (section 14-1): recorded span / awake estimate.
 * The awake estimate is the window minus known sleep/afk/screen-off
 * time outside blocks; gaps covered by neither blocks nor known markers are the
 * unknown gaps whose reduction defines "all recorded".
 * @param {!Array<!Object>} blocks Final blocks (toBlock shape).
 * @param {!Array<!Object>} records Raw records (for gap markers).
 * @param {number} windowStartMs
 * @param {number} windowEndMs
 * @param {!Object=} options Same options as makeBlocks(); used here to
 *     recognize launcher records as home-screen time.
 * @return {!Object} Coverage summary with classified gaps.
 */
export function computeCoverage(
    blocks, records, windowStartMs, windowEndMs, options = {}) {
  const normalized = applyRawEvents(
      (records || []).map(normalizeRecord).filter(Boolean), windowEndMs)
      .map((r) => (isLauncherRecord(r, options) ||
          isSystemIntrusion(r, options) || isIdleSelfApp(r)) ?
          {...r, kind: 'home'} : r);
  const markers = normalized.filter((r) => GAP_KINDS.has(r.kind));
  const clip = (s, e) => [Math.max(s, windowStartMs),
    Math.min(e, windowEndMs)];
  const blockIntervals = blocks
      .map((b) => clip(b.start_ms, b.end_ms))
      .filter(([s, e]) => e > s);
  const knownIntervals = markers
      .map((m) => clip(m.start_ms, m.end_ms))
      .filter(([s, e]) => e > s);
  const recordedMs = unionMs(blockIntervals);
  const knownGapMs = unionMs(knownIntervals);
  const windowMs = Math.max(0, windowEndMs - windowStartMs);
  const covered = [...blockIntervals, ...knownIntervals]
      .sort((a, b) => a[0] - b[0]);
  const gaps = [];
  let cursor = windowStartMs;
  for (const [s, e] of covered) {
    if (s > cursor) {
      gaps.push({start_ms: cursor, end_ms: s, kind: 'unknown'});
    }
    cursor = Math.max(cursor, e);
  }
  if (cursor < windowEndMs) {
    gaps.push({start_ms: cursor, end_ms: windowEndMs, kind: 'unknown'});
  }
  const unknownGapMs = gaps.reduce(
      (sum, g) => sum + (g.end_ms - g.start_ms), 0);
  // The window is exactly recorded + known-only + unknown. A block may
  // span a known gap (same-app merge across a short screen-off), so
  // subtracting all known time would count that overlap twice and
  // report better coverage than was achieved.
  const awakeMs = recordedMs + unknownGapMs;
  const knownGaps = markers
      .map((m) => {
        const [s, e] = clip(m.start_ms, m.end_ms);
        return {start_ms: s, end_ms: e, kind: m.kind};
      })
      .filter((g) => g.end_ms > g.start_ms);
  return {
    window_start_ms: windowStartMs,
    window_end_ms: windowEndMs,
    window_ms: windowMs,
    recorded_span_ms: recordedMs,
    active_ms: blocks.filter((b) => !isPresenceBlock(b))
        .reduce((sum, b) => sum + b.active_ms, 0),
    known_gap_ms: knownGapMs,
    awake_estimate_ms: awakeMs,
    coverage: awakeMs > 0 ? Math.min(1, recordedMs / awakeMs) : null,
    unknown_gap_ms: unknownGapMs,
    unknown_gaps: gaps.sort(
        (a, b) => (b.end_ms - b.start_ms) - (a.end_ms - a.start_ms)),
    known_gaps: knownGaps,
  };
}

/**
 * Raw-event sessionization (2026-12-18, the owner approved raw-leaning
 * architecture: send near-raw signals, decide server-side).
 * Collectors may send kind='event' point records with
 * meta.event_type instead of pre-judged intervals; the server pairs
 * them into the same interval records the pipeline already consumes,
 * so judgement (session cuts, interaction evidence, gap kinds) can
 * change here and apply to stored history without an app update.
 * Event types mirror Android UsageEvents: activity_resumed/paused/
 * stopped, screen_interactive/non_interactive, keyguard_shown/
 * hidden, user_interaction, notification_seen,
 * foreground_service_start/stop, device_shutdown/startup.
 * Foreground-stack model with transparent intrusions: Android can
 * resume a transient activity (launcher/recents overlay, system
 * sheet) over an app without pausing that app; when the transient
 * pauses, the app underneath is foreground again with no new
 * resumed event. A single-current model closed the underneath
 * app at the transient's resume and lost the rest of its session
 * (2026-12-19 00:45: Pixel Launcher resumed for 1s over a game
 * that never paused until 01:35, and 49 minutes vanished).
 * Launcher/system entries are therefore transparent: they do not
 * suspend the app underneath, whose segment runs through them.
 * Ordinary apps still suspend each other (the downstream
 * heuristics are tuned to those segments), paused removes its
 * entry wherever it sits, and screen-off, keyguard-shown and
 * shutdown clear the stack at their timestamp; startup clears at
 * the last prior event. Open intervals close at windowEndMs (now
 * for today), never in the future.
 * @param {!Array<!Object>} events Normalized kind='event' records.
 * @param {number} windowEndMs Close open intervals here.
 * @return {!Array<!Object>} Interval records (foreground/background/
 *     screen_off/lock), normalized shape.
 */
export function sessionizeEvents(events, windowEndMs) {
  const sorted = [...events].sort((a, b) =>
    a.start_ms - b.start_ms || a.end_ms - b.end_ms);
  const out = [];
  // Stack of resumed-but-not-paused apps; only the top is active.
  // Entry: {app,title,genre,active_since,interactions,transitions,
  // record}. active_since is null while suspended under another app.
  const stack = [];
  let screenOffSince = null;
  let lockedSince = null;
  const services = new Map(); // package -> {app,start_ms,source,device}
  let lastEventMs = null;
  const base = (r) => ({device: r.device, source: r.source,
    domain: null, project: null, received_at_ms: null});
  const top = () => stack[stack.length - 1] || null;
  const closeSegment = (entry, endMs) => {
    if (!entry || entry.active_since === null) return;
    if (endMs > entry.active_since) {
      out.push({...entry.record, kind: 'foreground',
        start_ms: entry.active_since, end_ms: endMs,
        app: entry.app, title: entry.title,
        input_active: entry.interactions > 0, passive: false,
        meta: {package: entry.title,
          ...(entry.genre ? {genre: entry.genre} : {}),
          interactions: entry.interactions,
          transitions: entry.transitions || 0,
          sessionized_from: 'event'}});
    }
    entry.active_since = null;
    entry.interactions = 0;
    entry.transitions = 0;
  };
  const clearStack = (endMs) => {
    for (const entry of stack) closeSegment(entry, endMs);
    stack.length = 0;
  };
  const isTransparent = (pkg, app) =>
    DEFAULT_LAUNCHER_PACKAGES.includes(pkg) ||
    DEFAULT_SYSTEM_PACKAGES.includes(pkg) ||
    DEFAULT_LAUNCHER_APPS.includes(app) ||
    DEFAULT_SYSTEM_APPS.includes(app);
  // Paused/stopped removes its entry wherever it sits; if it was
  // the top, the app underneath (never paused) is foreground again.
  const removeEntry = (pkg, t) => {
    const idx = stack.findIndex((e) => e.title === pkg);
    if (idx === -1) return;
    const wasTop = idx === stack.length - 1;
    closeSegment(stack[idx], t);
    stack.splice(idx, 1);
    if (wasTop && top() && top().active_since === null) {
      top().active_since = t;
    }
  };
  const closeGap = (kind, since, endMs, r) => {
    if (since !== null && endMs > since) {
      out.push({...base(r), kind, start_ms: since, end_ms: endMs,
        app: null, title: null, input_active: false, passive: true,
        meta: {sessionized_from: 'event'}});
    }
  };
  for (const r of sorted) {
    const t = r.start_ms;
    const type = r.meta && r.meta.event_type;
    const pkg = (r.meta && r.meta.package) || r.title;
    switch (type) {
      case 'activity_resumed': {
        if (!pkg) break;
        if (top() && top().title === pkg) {
          // In-app transition (chat list -> thread -> ...):
          // action evidence for short communication episodes.
          top().transitions = (top().transitions || 0) + 1;
          break;
        }
        if (!isTransparent(pkg, r.app)) {
          // Ordinary app: suspend everything currently active
          // (including a transparent overlay and the app under it).
          for (const entry of stack) closeSegment(entry, t);
        }
        const idx = stack.findIndex((e) => e.title === pkg);
        if (idx !== -1) {
          const [entry] = stack.splice(idx, 1);
          entry.app = r.app || entry.app;
          entry.active_since = t;
          stack.push(entry);
        } else {
          stack.push({app: r.app, title: pkg,
            genre: (r.meta && r.meta.genre) || null,
            active_since: t, interactions: 0, transitions: 0,
            record: base(r)});
        }
        break;
      }
      case 'activity_paused':
        if (pkg) removeEntry(pkg, t);
        break;
      case 'screen_non_interactive':
        clearStack(t);
        if (screenOffSince === null) screenOffSince = t;
        break;
      case 'screen_interactive':
        closeGap('screen_off', screenOffSince, t, r);
        screenOffSince = null;
        break;
      case 'keyguard_shown':
        clearStack(t);
        if (lockedSince === null) lockedSince = t;
        break;
      case 'keyguard_hidden':
        closeGap('lock', lockedSince, t, r);
        lockedSince = null;
        break;
      case 'user_interaction':
      case 'notification_seen': {
        const entry = pkg ?
          stack.find((e) => e.title === pkg) : top();
        if (entry) entry.interactions++;
        break;
      }
      case 'foreground_service_start':
        if (pkg && !services.has(pkg)) {
          services.set(pkg, {app: r.app, start_ms: t, record: base(r)});
        }
        break;
      case 'foreground_service_stop': {
        const svc = pkg && services.get(pkg);
        if (svc && t > svc.start_ms) {
          out.push({...svc.record, kind: 'background',
            start_ms: svc.start_ms, end_ms: t, app: svc.app,
            title: pkg, input_active: false, passive: true,
            meta: {package: pkg, source: 'foreground-service',
              sessionized_from: 'event'}});
        }
        if (pkg) services.delete(pkg);
        break;
      }
      case 'device_shutdown':
        clearStack(t);
        break;
      case 'device_startup':
        clearStack(lastEventMs ?? t);
        break;
      default:
        break; // activity_stopped and unknowns: evidence only.
    }
    lastEventMs = t;
  }
  const end = Number.isFinite(windowEndMs) ? windowEndMs :
    (lastEventMs ?? 0);
  for (const entry of stack) closeSegment(entry, end);
  if (sorted.length) {
    closeGap('screen_off', screenOffSince, end, sorted[0]);
    closeGap('lock', lockedSince, end, sorted[0]);
    for (const [pkg, svc] of services) {
      if (end > svc.start_ms) {
        out.push({...svc.record, kind: 'background',
          start_ms: svc.start_ms, end_ms: end, app: svc.app,
          title: pkg, input_active: false, passive: true,
          meta: {package: pkg, source: 'foreground-service',
            sessionized_from: 'event'}});
      }
    }
  }
  return out.sort((a, b) => a.start_ms - b.start_ms ||
    a.end_ms - b.end_ms);
}

/**
 * Replaces legacy interval records with sessionized raw events,
 * per source: when a source sends kind='event' records, its
 * pre-judged foreground/gap/background intervals (old app
 * versions, transition days) are superseded and dropped to avoid
 * double counting. Media-session detail intervals are kept (they
 * carry titles events do not). Sources without events pass
 * through unchanged (backward compatibility).
 * @param {!Array<!Object>} normalized Normalized records.
 * @param {number} windowEndMs
 * @return {!Array<!Object>}
 */
function applyRawEvents(normalized, windowEndMs) {
  const events = normalized.filter((r) => r.kind === 'event');
  if (!events.length) return normalized;
  const eventSources = new Set(events.map((r) => r.source));
  const kept = normalized.filter((r) => {
    if (r.kind === 'event') return false;
    if (!eventSources.has(r.source)) return true;
    // Media detail layer survives; judged intervals do not.
    return r.meta && r.meta.source === 'media-session';
  });
  return [...kept, ...sessionizeEvents(events, windowEndMs)];
}

/**
 * Calendar presence (source 'calendar-presence'): the phone
 * watches the places of scheduled calendar events and sends only
 * probable leave/return point records — kind 'event', app
 * '予定場所', title 'たぶん出た' / 'たぶん戻った', and meta
 * {event_type: 'calendar_leave' | 'calendar_return',
 * calendar_event_ref, event_title, confidence, scheduled_start,
 * scheduled_end}. No coordinates ever arrive, and only those
 * whitelisted meta fields are read here, so nothing else in meta
 * can reach a block or the calendar. Leave/return pair per
 * calendar_event_ref into one absence block ('<event_title> ·
 * 離席', app '予定場所'); the records themselves never enter the
 * generic activity pipeline, so they cannot form fragments.
 */

/** Duplicate leave/return detections within this window collapse. */
const CALENDAR_PRESENCE_DUP_MS = 10 * 60_000;

/**
 * Parses a meta time: epoch ms number, numeric string, or ISO.
 * @param {*} value
 * @return {?number}
 */
function parseMetaTimeMs(value) {
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    return Number(value.trim());
  }
  return parseTimeMs(value);
}

/**
 * Normalizes a confidence value: a finite number in 0..100, or a
 * short label string; anything else is unknown (null).
 * @param {*} value
 * @return {?(number|string)}
 */
function confidenceValue(value) {
  if (typeof value === 'number' && Number.isFinite(value) &&
      value >= 0 && value <= 100) {
    return value;
  }
  if (typeof value === 'string' && value.trim()) {
    return value.trim().slice(0, 32);
  }
  return null;
}

/**
 * Extracts one calendar-presence point event from a normalized
 * record, or null when it is not a leave/return.
 * @param {!Object} r Normalized record.
 * @return {?Object}
 */
function calendarPresenceEvent(r) {
  const meta = r.meta || {};
  const type = meta.event_type;
  if (type !== 'calendar_leave' && type !== 'calendar_return') {
    return null;
  }
  const ref = meta.calendar_event_ref;
  const eventTitle = typeof meta.event_title === 'string' &&
      meta.event_title.trim() ? meta.event_title.trim() : null;
  return {
    type,
    at_ms: r.start_ms,
    calendar_event_ref: (typeof ref === 'string' && ref.trim()) ?
        ref.trim() :
        (typeof ref === 'number' && Number.isFinite(ref) ?
            String(ref) : null),
    event_title: eventTitle,
    confidence: confidenceValue(meta.confidence),
    scheduled_start_ms: parseMetaTimeMs(
        meta.scheduled_start ?? meta.scheduled_start_ms),
    scheduled_end_ms: parseMetaTimeMs(
        meta.scheduled_end ?? meta.scheduled_end_ms),
  };
}

/**
 * Builds one absence block from a leave and its return (or null
 * return for an unpaired leave closed at endMs).
 * @param {!Object} leave
 * @param {?Object} ret
 * @param {number} endMs Block end (return time, or the unpaired
 *     leave's scheduled_end / window end).
 * @param {string} endSource 'return' | 'scheduled_end' | 'window_end'.
 * @return {!Object} Block in toBlock shape plus calendar_presence.
 */
function calendarAbsenceBlock(leave, ret, endMs, endSource) {
  const eventTitle = leave.event_title ||
      (ret && ret.event_title) || null;
  const title = eventTitle ? `${eventTitle} · 離席` : '予定場所 · 離席';
  const numericConfidences = [leave.confidence,
    ret && ret.confidence]
      .filter((c) => typeof c === 'number');
  return {
    app: '予定場所',
    apps: null,
    title,
    titles: [title],
    media_titles: [],
    media_plays: [],
    domain: null,
    project: null,
    start_ms: leave.at_ms,
    end_ms: endMs,
    start: new Date(leave.at_ms).toISOString(),
    end: new Date(endMs).toISOString(),
    span_ms: endMs - leave.at_ms,
    active_ms: endMs - leave.at_ms,
    passive: true,
    detour_ms: 0,
    detours: [],
    timeline: [],
    context: null,
    gap_before_ms: null,
    gap_before_kind: null,
    session_index: 0,
    sphere_index: 0,
    is_session_start: false,
    is_sphere_start: false,
    detour_candidate: false,
    pattern: null,
    connected_gaps: [],
    parallel_media: [],
    action_count: 0,
    action_exception: false,
    cluster: 'Other',
    genre: null,
    calendar_presence: {
      calendar_event_ref: leave.calendar_event_ref ||
          (ret && ret.calendar_event_ref) || null,
      event_title: eventTitle,
      paired: Boolean(ret),
      leave_ms: leave.at_ms,
      return_ms: ret ? ret.at_ms : null,
      leave_confidence: leave.confidence,
      return_confidence: ret ? ret.confidence : null,
      confidence: numericConfidences.length ?
          Math.min(...numericConfidences) :
          (leave.confidence ?? (ret && ret.confidence) ?? null),
      scheduled_start_ms: leave.scheduled_start_ms ??
          (ret && ret.scheduled_start_ms) ?? null,
      scheduled_end_ms: leave.scheduled_end_ms ??
          (ret && ret.scheduled_end_ms) ?? null,
      end_source: endSource,
    },
  };
}

/**
 * Pairs calendar-presence leave/return events per
 * calendar_event_ref into absence blocks. An unpaired leave
 * extends to its scheduled_end when known (and after the leave),
 * else to the window end. Absences shorter than
 * calendarPresenceMinMs are noise and dropped. An unpaired
 * return forms no block; it is returned for point annotation of
 * an overlapping block.
 * @param {!Array<!Object>} records Normalized calendar-presence
 *     records.
 * @param {number} windowEndMs
 * @param {!Object} opts
 * @return {{blocks: !Array<!Object>, unpairedReturns: !Array<!Object>}}
 */
function calendarPresenceBlocks(records, windowEndMs, opts) {
  const minMs = opts.calendarPresenceMinMs ?? 3 * 60_000;
  const groups = new Map();
  for (const r of records) {
    const ev = calendarPresenceEvent(r);
    if (!ev) continue;
    // Contract pairs per calendar_event_ref; without one, fall
    // back to event identity so a missing ref still pairs
    // instead of fragmenting.
    const key = ev.calendar_event_ref ??
        `title:${ev.event_title || ''}|${ev.scheduled_start_ms ?? ''}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(ev);
  }
  const blocks = [];
  const unpairedReturns = [];
  const pushBlock = (leave, ret, endMs, endSource) => {
    if (endMs - leave.at_ms >= minMs) {
      blocks.push(calendarAbsenceBlock(leave, ret, endMs, endSource));
    }
  };
  const closeUnpairedLeave = (leave) => {
    if (leave.scheduled_end_ms !== null &&
        leave.scheduled_end_ms > leave.at_ms) {
      pushBlock(leave, null, leave.scheduled_end_ms, 'scheduled_end');
    } else {
      pushBlock(leave, null, windowEndMs, 'window_end');
    }
  };
  for (const events of groups.values()) {
    events.sort((a, b) => a.at_ms - b.at_ms ||
        (a.type === b.type ? 0 :
            a.type === 'calendar_leave' ? -1 : 1));
    let pendingLeave = null;
    let lastReturnMs = null;
    for (const ev of events) {
      if (ev.type === 'calendar_leave') {
        if (pendingLeave &&
            ev.at_ms - pendingLeave.at_ms <=
                CALENDAR_PRESENCE_DUP_MS) {
          // Duplicate detection of the same leave: keep the
          // earliest time, fill in anything it lacked.
          pendingLeave.confidence ??= ev.confidence;
          pendingLeave.event_title ??= ev.event_title;
          pendingLeave.scheduled_start_ms ??= ev.scheduled_start_ms;
          pendingLeave.scheduled_end_ms ??= ev.scheduled_end_ms;
          continue;
        }
        if (pendingLeave) closeUnpairedLeave(pendingLeave);
        pendingLeave = ev;
      } else if (pendingLeave && ev.at_ms > pendingLeave.at_ms) {
        pushBlock(pendingLeave, ev, ev.at_ms, 'return');
        pendingLeave = null;
        lastReturnMs = ev.at_ms;
      } else if (pendingLeave) {
        // Return at/before the pending leave: stale, ignore.
        continue;
      } else if (lastReturnMs !== null &&
          ev.at_ms - lastReturnMs <= CALENDAR_PRESENCE_DUP_MS) {
        continue; // Duplicate detection of the same return.
      } else {
        unpairedReturns.push(ev);
        lastReturnMs = ev.at_ms;
      }
    }
    if (pendingLeave) closeUnpairedLeave(pendingLeave);
  }
  blocks.sort((a, b) => a.start_ms - b.start_ms);
  unpairedReturns.sort((a, b) => a.at_ms - b.at_ms);
  return {blocks, unpairedReturns};
}

/**
 * Claude Code point records (prompt / SessionStart / SessionEnd /
 * Stop-without-prompt, all start == end) are annotation, not
 * activity (2026-12-20/22: titled prompt points and session points
 * formed standalone 0-minute calendar blocks and 0-2min fragments).
 * Each point merges its title/context/project into a Claude
 * interval that contains it (or starts within 2min after it, for
 * clock/rounding skew between the prompt point and the Stop
 * interval that begins at the same prompt); a point with no such
 * interval is dropped, so a lone prompt never becomes a block.
 * Real work still appears through its Stop/session interval
 * (kept at >= claudeMinBlockMs; see the noise filter).
 * @param {!Array<!Object>} activity Normalized activity records.
 * @return {!Array<!Object>} Activity without Claude point records.
 */
function annotateClaudePoints(activity) {
  const isClaudePoint = (r) => r.app === 'Claude Code' &&
      r.end_ms <= r.start_ms;
  const points = activity.filter(isClaudePoint);
  if (!points.length) return activity;
  const intervals = activity.filter((r) =>
    r.app === 'Claude Code' && r.end_ms > r.start_ms);
  for (const point of points) {
    let best = null;
    let bestScore = Infinity;
    for (const iv of intervals) {
      if (point.start_ms < iv.start_ms - 2 * 60_000 ||
          point.start_ms > iv.end_ms) continue;
      // Prefer a containing interval, then same project, then the
      // narrowest span (most specific session).
      const contained = point.start_ms >= iv.start_ms ? 0 : 1;
      const projectMismatch = point.project && iv.project &&
          point.project !== iv.project ? 1 : 0;
      const score = contained * 4 + projectMismatch * 2 +
          Math.min(1, (iv.end_ms - iv.start_ms) / (24 * 3600_000));
      if (score < bestScore) {
        bestScore = score;
        best = iv;
      }
    }
    if (!best) continue; // Lone point: no block, by design.
    if (point.title) {
      if (!best.title) best.title = point.title;
      best.titles = best.titles || (best.title ? [best.title] : []);
      if (!best.titles.includes(point.title)) {
        best.titles.push(point.title);
      }
    }
    if (!best.project && point.project) best.project = point.project;
    const pointContext = contextFromMeta(point.meta);
    if (pointContext) {
      best.meta = best.meta || {};
      const merged = mergeContext(
          contextFromMeta(best.meta), pointContext);
      best.meta = {...best.meta, context: {
        ...(merged.cwd ? {cwd: merged.cwd} : {}),
        prompts: merged.prompts,
        ...(merged.prompt_count ?
          {prompt_count: merged.prompt_count} : {}),
        files: merged.files,
        ...(merged.result ? {result: merged.result} : {}),
      }};
    }
  }
  return activity.filter((r) => !isClaudePoint(r));
}

/**
 * Main entry: records -> {blocks, coverage}.
 * @param {!Array<!Object>} records Raw records for ONE device.
 * @param {!Object=} options Overrides for DEFAULT_OPTIONS, plus:
 *     windowStartMs/windowEndMs: coverage window (default: first
 *     record start to last record end).
 * @return {{blocks: !Array<!Object>, coverage: !Object}}
 */
export function makeBlocks(records, options = {}) {
  const opts = {...DEFAULT_OPTIONS, ...options};
  // Provisional (today) records must never stretch into the future:
  // an ongoing session closed at day end by a collector is capped at
  // run time, and records starting in the future are dropped.
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : null;
  const normalized = (records || []).map(normalizeRecord).filter(Boolean)
      .filter((r) => nowMs === null || r.start_ms < nowMs)
      .map((r) => nowMs === null ? r :
          {...r, end_ms: Math.min(r.end_ms, nowMs)});
  // 0. dedupe exact repeats, sort.
  const seen = new Set();
  const deduped = [];
  for (const r of normalized) {
    // event_type / calendar_event_ref distinguish point events
    // that share time, app and title (two calendar places left
    // in the same minute are two leaves, not a duplicate).
    const key = [r.kind, r.app, r.title, r.domain, r.start_ms, r.end_ms,
      (r.meta && r.meta.event_type) || '',
      (r.meta && r.meta.calendar_event_ref) || ''].join('|');
    if (!seen.has(key)) {
      seen.add(key);
      deduped.push(r);
    }
  }
  deduped.sort((a, b) => a.start_ms - b.start_ms || a.end_ms - b.end_ms);
  // Raw-leaning: sessionize kind='event' records server-side,
  // superseding that source's legacy judged intervals.
  const rawWindowEnd = options.windowEndMs ??
      (nowMs ?? (deduped.length ?
        Math.max(...deduped.map((r) => r.end_ms)) : 0));
  const homeEventsEarly = deduped.filter(
      (r) => r.source === 'home-presence');
  // Same for calendar presence: kind 'event' records are consumed
  // by applyRawEvents/sessionizeEvents, so capture them first.
  const calendarEventsEarly = deduped.filter(
      (r) => r.source === 'calendar-presence');
  // Places say where, notes say what the owner thought; neither is use.
  const placeEvents = deduped.filter((r) => r.source === 'place');
  const sessionized = [...applyRawEvents(deduped.filter(
      (r) => r.source !== 'place' && r.source !== 'note'), rawWindowEnd)];
  deduped.length = 0;
  deduped.push(...sessionized.sort((a, b) =>
    a.start_ms - b.start_ms || a.end_ms - b.end_ms));
  // Phantom-session defence (DESIGN.md sections 15, 16-4): a
  // foreground session cannot end after the server received it
  // (collectors cap provisional ends at collection time; an end
  // hours past receipt is a day-end-closed ongoing session, e.g.
  // ScreenTime Bridge 17:03-24:00 received at 17:03), and within
  // one source the foreground is single-current-app, so a session
  // ends by the next foreground record's start. The 5-minute slack
  // absorbs clock offset between device and server.
  for (let i = 0; i < deduped.length; i++) {
    const r = deduped[i];
    if (r.received_at_ms !== null &&
        r.end_ms > r.received_at_ms + 5 * 60_000) {
      r.end_ms = Math.max(r.start_ms, r.received_at_ms);
    }
  }
  // Media-session cap: a background video whose pause/stop/
  // destroyed callback was missed (or whose provisional interval
  // kept being resent) must not stretch for hours. Without
  // foreground corroboration of the same app, a media interval
  // ends at most 2h after it starts; foreground use of the app
  // corroborates playback up to its end plus a 15-minute grace.
  for (const r of deduped) {
    if (!(r.meta && r.meta.source === 'media-session')) continue;
    let corroboratedEnd = r.start_ms;
    for (const other of deduped) {
      if (other === r || other.kind !== 'foreground' ||
          other.passive || other.app !== r.app) continue;
      if (other.start_ms < r.end_ms && other.end_ms > r.start_ms) {
        corroboratedEnd = Math.max(corroboratedEnd, other.end_ms);
      }
    }
    const cap = Math.max(r.start_ms + 2 * 3600_000,
        corroboratedEnd + 15 * 60_000);
    if (r.end_ms > cap) r.end_ms = cap;
  }
  const lastForegroundBySource = new Map();
  for (const r of deduped) {
    if (r.kind !== 'foreground' || r.passive) continue;
    // Transparent intrusions (launcher/system overlay over an
    // unpaused app, see sessionizeEvents) neither truncate the
    // app underneath nor become the truncating foreground.
    if (isLauncherRecord(r, opts) || isSystemIntrusion(r, opts)) {
      continue;
    }
    const prev = lastForegroundBySource.get(r.source);
    if (prev && prev.end_ms > r.start_ms && r.start_ms > prev.start_ms) {
      prev.end_ms = r.start_ms;
    }
    lastForegroundBySource.set(r.source, r);
  }
  // One block belongs to one day: an interval crossing midnight is cut
  // at the window edge, so the two days share it instead of both
  // showing it in full. Runs after sessionization because the state
  // that opens a day (screen off since 23:10) is known only from
  // events before it.
  const clipStartMs = options.windowStartMs ?? -Infinity;
  const clipEndMs = options.windowEndMs ?? Infinity;
  const clipped = deduped.filter((r) => r.end_ms > r.start_ms ?
      r.end_ms > clipStartMs && r.start_ms < clipEndMs :
      r.start_ms >= clipStartMs && r.start_ms <= clipEndMs)
      .map((r) => ({...r, start_ms: Math.max(r.start_ms, clipStartMs),
        end_ms: Math.min(r.end_ms, clipEndMs)}));
  deduped.length = 0;
  deduped.push(...clipped);
  // Launcher = base layer: reclassify as 'home' gap markers so they
  // form no block, gaps read as home (not unknown), and merges
  // across them obey the distance cap.
  for (let i = 0; i < deduped.length; i++) {
    if (isLauncherRecord(deduped[i], opts) ||
        isSystemIntrusion(deduped[i], opts) ||
        isIdleSelfApp(deduped[i])) {
      deduped[i] = {...deduped[i], kind: 'home'};
    }
  }
  // Muse conversation annotations (source 'muse-annotation'):
  // not activity themselves; they annotate the overlapping Muse
  // block with what was discussed (one line, daily batch).
  const annotations = deduped.filter(
      (r) => r.source === 'muse-annotation' && r.title);
  const audioSegments = deduped.filter(
      (r) => r.source === 'audio' || r.kind === 'audio');
  // Home presence (DayLog 3.6): only leave/return timestamps ever
  // arrive — the home coordinates stay on the phone. Pair them
  // into away intervals; an unpaired leave stays open to the
  // window end, an unpaired return opens at the window start.
  const homeEvents = homeEventsEarly
      .sort((a, b) => a.start_ms - b.start_ms);
  const gapMarkers = deduped.filter((r) => GAP_KINDS.has(r.kind));
  const activity = deduped.filter((r) => !GAP_KINDS.has(r.kind) && r.app &&
      r.source !== 'muse-annotation' && r.source !== 'audio' &&
      r.source !== 'home-presence' &&
      r.source !== 'calendar-presence' &&
      r.kind !== 'audio' &&
      // Foreground-service background intervals are evidence, not
      // activity: an always-on service (e.g. BuzzKill) would
      // otherwise become one giant block absorbing the day.
      !(r.kind === 'background' && r.meta &&
        r.meta.source === 'foreground-service'));

  // 1. heartbeat merge + flood. Claude point records annotate
  // their interval first and never enter block formation alone.
  let segments = heartbeatMerge(annotateClaudePoints(activity), opts);
  // 2. AFK trim.
  segments = afkTrim(segments, gapMarkers, opts);
  segments.sort((a, b) => a.start_ms - b.start_ms);
  // Pattern detection runs on the heartbeat sequence, before
  // same-app merging and noise drop erase the alternation
  // (short Calendar checks between Muse stretches are the
  // pattern, not noise to drop first).
  segments = markShortCommunication(segments, opts);
  segments = attachParallelMedia(segments, opts);
  segments = detectRoundTrips(segments, opts);
  // 3. noise drop, same-app merge, detour folding. Merge/fold can
  // create new same-app adjacencies, so run merge once more after.
  segments = mergeSameApp(segments, gapMarkers, opts);
  segments = segments.filter((seg) => {
    // Media-title detail may be shorter; everything else needs
    // >= 10s of active time. A Claude segment needs a real
    // interval (>= claudeMinBlockMs): a title alone no longer
    // rescues a zero/short span into a standalone block
    // (prompt/session points already annotated their interval
    // above, and a lone prompt with no Stop interval is not
    // calendar activity).
    if ((seg.media_titles || []).length) {
      return seg.end_ms - seg.start_ms > opts.noiseMs ||
          (seg.titles || []).length > 0;
    }
    if (seg.app === 'Claude Code') {
      return seg.end_ms - seg.start_ms >= opts.claudeMinBlockMs;
    }
    return activeMs(seg) >= opts.minForegroundMs;
  });
  segments = mergeShortSeries(segments, gapMarkers, opts);
  segments = foldDetours(segments, gapMarkers, opts);
  segments = mergeSameApp(segments, gapMarkers, opts);
  segments = trimForegroundOverlaps(resolveDominant(segments, opts));
  if (opts.deviceType === 'phone') {
    segments = singleLinePhone(segments, opts);
    // Per-item, several-minutes-or-more (2026-12-19): phone
    // blocks under 3min active are not calendar items; short
    // important items already survive as timeline detours inside
    // neighbours. Media-title blocks are exempt (important on top).
    segments = segments.filter((seg) =>
      activeMs(seg) >= (opts.minPhoneBlockMs ?? 3 * 60_000) ||
      (seg.media_titles || []).length > 0 || seg.pattern ||
      seg.action_exception ||
      (seg.parallel_media || []).some((m) => m.in_title));
  }
  segments.sort((a, b) => a.start_ms - b.start_ms);
  segments = mergeConnectable(segments, gapMarkers, opts, activity);
  // 5-6. sessions + detour candidates.
  annotateBlocks(segments, gapMarkers, opts, activity);
  const blocks = segments.map(toBlock);
  for (const ann of annotations) {
    let best = null;
    let bestOverlap = 0;
    for (const block of blocks) {
      if (!/\bmuse\b/i.test(block.app || '')) continue;
      const overlap = Math.min(block.end_ms, ann.end_ms) -
          Math.max(block.start_ms, ann.start_ms);
      if (overlap > bestOverlap) { bestOverlap = overlap; best = block; }
    }
    if (best) {
      (best.annotations = best.annotations || []).push({
        title: ann.title, start_ms: ann.start_ms, end_ms: ann.end_ms,
      });
    }
  }
  // Audio layer: attach to overlapping activity block; create an
  // own scene block only when no activity covers it (train etc).
  for (const audio of audioSegments) {
    const item = {
      title: audio.title, scene: (audio.meta && audio.meta.scene) || audio.app,
      labels: (audio.meta && audio.meta.labels) || [],
      transcript: (audio.meta && audio.meta.transcript) || '',
      // v3.8 DayLog: timestamped lines/events (offsets in seconds
      // from segment start). Absent on older records.
      transcript_lines: (audio.meta && audio.meta.transcript_lines) || [],
      label_events: (audio.meta && audio.meta.label_events) || [],
      speech_seconds: (audio.meta && audio.meta.speech_seconds) || 0,
      evidence: (audio.meta && audio.meta.evidence) || [],
      start_ms: audio.start_ms, end_ms: audio.end_ms,
    };
    let best = null; let bestOverlap = 0;
    for (const block of blocks) {
      const overlap = Math.min(block.end_ms, audio.end_ms) -
          Math.max(block.start_ms, audio.start_ms);
      if (overlap > bestOverlap) { bestOverlap = overlap; best = block; }
    }
    if (best && bestOverlap >= Math.min(3 * 60_000,
        (audio.end_ms - audio.start_ms) / 2)) {
      (best.audio_segments = best.audio_segments || []).push(item);
    } else if (audio.end_ms - audio.start_ms >= 3 * 60_000) {
      blocks.push({
        app: item.scene || '音声', title: audio.title,
        start_ms: audio.start_ms, end_ms: audio.end_ms,
        span_ms: audio.end_ms - audio.start_ms,
        active_ms: audio.end_ms - audio.start_ms,
        audio_segments: [item], cluster: 'Other',
      });
    }
  }
  // Away intervals as their own blocks (外出中), with the exact
  // leave/return times in the description. Short hops under
  // 10 minutes are noise (geofence flutter / nearby errand edge)
  // unless both endpoints are known.
  {
    const windowStart = options.windowStartMs ??
        (deduped.length ? deduped[0].start_ms : 0);
    const windowEnd = options.windowEndMs ??
        (deduped.length ? Math.max(...deduped.map((r) => r.end_ms)) : windowStart);
    let leaveMs = null;
    const away = [];
    for (const ev of homeEvents) {
      const type = ev.meta && ev.meta.event_type;
      if (type === 'home_leave' && leaveMs === null) {
        leaveMs = ev.start_ms;
      } else if (type === 'home_return') {
        away.push({start_ms: Math.max(leaveMs ?? windowStart, windowStart),
          end_ms: ev.start_ms,
          leave_ms: leaveMs, return_ms: ev.start_ms});
        leaveMs = null;
      }
    }
    // A leave from before the window with no return is not carried into
    // this day: the return may simply have been missed.
    if (leaveMs !== null && leaveMs >= windowStart) {
      away.push({start_ms: leaveMs, end_ms: windowEnd,
        leave_ms: leaveMs, return_ms: null});
    }
    for (const iv of away) {
      if (iv.end_ms - iv.start_ms < 10 * 60_000 &&
          !(iv.leave_ms !== null && iv.return_ms !== null)) continue;
      if (iv.end_ms <= iv.start_ms) continue;
      blocks.push({
        app: '外出中', title: '外出中',
        start_ms: iv.start_ms, end_ms: iv.end_ms,
        span_ms: iv.end_ms - iv.start_ms,
        active_ms: iv.end_ms - iv.start_ms,
        home_events: [
          ...(iv.leave_ms !== null ?
            [{type: 'home_leave', at_ms: iv.leave_ms}] : []),
          ...(iv.return_ms !== null ?
            [{type: 'home_return', at_ms: iv.return_ms}] : []),
        ],
        cluster: 'Other',
      });
    }
  }
  // Calendar-presence absences as their own blocks (予定場所),
  // paired per calendar_event_ref; see calendarPresenceBlocks.
  // An unpaired return annotates the overlapping block as a
  // point note instead of forming a fragment of its own.
  if (calendarEventsEarly.length) {
    const presenceWindowEnd = options.windowEndMs ?? rawWindowEnd;
    const presence = calendarPresenceBlocks(
        calendarEventsEarly, presenceWindowEnd, opts);
    const inWindow = presence.blocks.filter((b) =>
      b.end_ms > clipStartMs && b.start_ms < clipEndMs &&
      // As with home: never extend an unreturned leave into a new day.
      !(b.start_ms < clipStartMs &&
        b.calendar_presence.end_source === 'window_end'));
    for (const b of inWindow) {
      if (b.start_ms >= clipStartMs) continue;
      b.start_ms = clipStartMs;
      b.start = new Date(b.start_ms).toISOString();
      b.span_ms = b.active_ms = b.end_ms - b.start_ms;
    }
    blocks.push(...inWindow);
    for (const ret of presence.unpairedReturns) {
      const overlapping = blocks.filter((b) =>
        b.start_ms <= ret.at_ms && ret.at_ms <= b.end_ms);
      // Prefer a real activity block over another absence/away
      // block, then the narrowest span (most specific context).
      overlapping.sort((a, b) =>
        (a.calendar_presence ? 1 : 0) - (b.calendar_presence ? 1 : 0) ||
        (a.end_ms - a.start_ms) - (b.end_ms - b.start_ms));
      const target = overlapping[0];
      if (!target) continue;
      (target.calendar_presence_notes =
          target.calendar_presence_notes || []).push({
            type: 'calendar_return',
            at_ms: ret.at_ms,
            calendar_event_ref: ret.calendar_event_ref,
            event_title: ret.event_title,
            confidence: ret.confidence,
          });
    }
    for (const block of blocks) {
      if (block.calendar_presence_notes) {
        block.calendar_presence_notes.sort((a, b) => a.at_ms - b.at_ms);
      }
    }
  }
  blocks.sort((a, b) => a.start_ms - b.start_ms);
  for (const block of blocks) {
    if (block.annotations) {
      block.annotations.sort((a, b) => a.start_ms - b.start_ms);
    }
  }

  const windowStartMs = options.windowStartMs ??
      (deduped.length ? deduped[0].start_ms : 0);
  const windowEndMs = options.windowEndMs ??
      (deduped.length ?
        Math.max(...deduped.map((r) => r.end_ms)) : windowStartMs);
  const coverage = computeCoverage(
      blocks, deduped, windowStartMs, windowEndMs, opts);
  // After coverage: being somewhere does not mean the time was recorded.
  if (placeEvents.length) {
    blocks.push(...placeBlocks(placeEvents, windowStartMs, windowEndMs));
    blocks.sort((a, b) => a.start_ms - b.start_ms);
  }
  return {blocks, coverage};
}

/**
 * Cross-device linking (2026-12-18 「連結できるMuseは連結」):
 * Muse app blocks link to overlapping/adjacent (±15min) Claude
 * Code blocks on other devices, and vice versa; same-project
 * blocks across devices link too. Links land in block.related and
 * the calendar description, so phone dialogue and Mac work read
 * as one thread instead of two unrelated calendars.
 * @param {!Object<string, !Array<!Object>>} blocksByDevice
 * @return {!Object<string, !Array<!Object>>} Same map, annotated.
 */
export function linkRelatedBlocks(blocksByDevice) {
  const flat = [];
  for (const [device, blocks] of Object.entries(blocksByDevice)) {
    for (const block of blocks) flat.push({device, block});
  }
  const isMuse = (b) => /\bmuse\b/i.test(b.app || '');
  const isClaude = (b) => /claude code/i.test(b.app || '');
  const near = (a, b) => a.start_ms <= b.end_ms + 15 * 60_000 &&
      b.start_ms <= a.end_ms + 15 * 60_000;
  for (const {device, block} of flat) {
    const related = [];
    for (const other of flat) {
      if (other.device === device || other.block === block) continue;
      const o = other.block;
      const museClaude = (isMuse(block) && isClaude(o)) ||
          (isClaude(block) && isMuse(o));
      const sameProject = block.project && o.project &&
          block.project === o.project;
      if ((museClaude || sameProject) && near(block, o)) {
        related.push({
          device: other.device, app: o.app,
          title: (o.titles || []).find((t) => t) || o.title || null,
          project: o.project || null,
          start_ms: o.start_ms, end_ms: o.end_ms,
          relation: museClaude ? 'muse-claude' : 'same-project',
        });
      }
    }
    if (related.length) block.related = related.slice(0, 5);
  }
  return blocksByDevice;
}
