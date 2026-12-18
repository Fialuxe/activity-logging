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
 *   3. classification by regex rules, project > domain > app > title
 *   4. block formation per device: <= 5s noise dropped; same-app
 *      reappearance merges across a gap <= 10min only when the gap is
 *      idle/afk/screen-off or unknown-but-short; detours < 2min fold
 *      into a neighbouring block's notes; >= 2min is its own block.
 *      EVERY merge/fold has a distance cap (section 14: the prototype's
 *      first version folded across a 01:39-06:53 sleep gap; that must
 *      never happen again — see the regression tests).
 *   5. session boundaries: > 15min gap = device session boundary,
 *      > 30min = working-sphere boundary.
 *   6. detour candidates: A-B-A return pattern + B's category differs
 *      from the dominant category of the preceding 30min (the anchor),
 *      unless a rescue rule exempts B (e.g. buying parts on Amazon).
 *      Labelled candidate only, never asserted.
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
  mergeGapMs: 10 * 60_000,
  detourMaxMs: 2 * 60_000,
  sessionGapMs: 15 * 60_000,
  sphereGapMs: 30 * 60_000,
  anchorWindowMs: 30 * 60_000,
  // Semantic merge (2026-12-18): adjacent blocks of the same
  // activity category merge across gaps up to this long.
  categoryMergeGapMs: 20 * 60_000,
  // Edge foreground at/above this active time is intentional use
  // (2026-12-18): it stays an independent block, never folded into
  // or merged with neighbouring category blocks. Shorter Edge
  // stretches fold/merge as before. 5min matches the AFK/absorb
  // threshold already used in this pipeline.
  edgeIndependentMs: 5 * 60_000,
  // 'pc' | 'phone'. Phone disables AFK trim (screen-off ends sessions).
  deviceType: 'pc',
};

/**
 * Default classification rules. A rule matches when its pattern matches
 * the named field; fields are tried in project > domain > app > title
 * order, rules within a field in array order (higher `priority` first).
 * `rescue: true` exempts a match from detour-candidate labelling
 * (section 7 step 6 keyword rescue). This is a starting set, meant to
 * be edited as the user's own rules accumulate; callers may pass their
 * own array via options.rules.
 */
export const DEFAULT_RULES = [
  {field: 'project', pattern: 'example-project', category: 'example-project'},
  {field: 'domain', pattern: '(^|\\.)amazon\\.', category: 'shopping'},
  {
    field: 'domain',
    pattern: '(^|\\.)youtube\\.|(^|\\.)youtu\\.be$',
    category: 'watching',
  },
  {field: 'domain', pattern: 'github\\.com$', category: 'making'},
  {field: 'domain', pattern: 'docs\\.google\\.com$', category: 'making'},
  {field: 'app', pattern: 'unity', category: 'making'},
  {
    field: 'app',
    pattern: 'code|visual studio|intellij|android studio',
    category: 'making',
  },
  // Life units derived from 2026-12-17/18 records (DESIGN s20):
  // lab contact and personal contact are different boundaries;
  // transit apps mark movement, clock/alexa/sleep mark rhythm.
  {field: 'app', pattern: '平戸バス|乗換|maps|transit', category: 'move'},
  {
    field: 'app',
    pattern: 'clock|alexa|sleep|health|settings|files|play services',
    category: 'rhythm',
  },
  {field: 'app', pattern: 'line|bumble|tinder|pairs', category: 'personal'},
  {
    field: 'app',
    pattern: 'slack|discord|teams',
    category: 'lab',
  },
  {
    field: 'app',
    pattern: 'screentime bridge|nutrition bridge|activity log',
    category: 'making',
  },
  {field: 'app', pattern: 'chrome|edge|firefox|safari', category: 'research'},
  {field: 'app', pattern: 'claude code', category: 'making'},
  {field: 'app', pattern: '\\bmuse\\b', category: 'dialogue'},
  {field: 'app', pattern: 'gmail|mail|calendar|drive|sheets|slides|notion|bank|証券|paypay|wallet', category: 'check'},
  {field: 'app', pattern: 'docs', category: 'making'},
  {field: 'app', pattern: 'youtube|netflix|prime video|hulu|twitch', category: 'watching'},
  {field: 'app', pattern: 'spotify|apple music|youtube music', category: 'music'},
  {field: 'app', pattern: 'zoom|meet|webex', category: 'lab'},
  {field: 'app', pattern: 'google$', category: 'research'},
  {field: 'domain', pattern: 'spotify\\.|music\\.', category: 'music'},
  {field: 'domain', pattern: 'wikipedia|scholar|arxiv|qiita|zenn', category: 'study'},
  {field: 'title', pattern: 'amazon', category: 'shopping'},
];

/** Display labels for activity categories (calendar titles). */
export const CATEGORY_LABELS = {
  making: '制作・作業',
  dialogue: '相談・対話',
  research: '調べもの',
  watching: '動画視聴',
  music: '音楽',
  lab: '研究室・連絡',
  personal: '私的連絡',
  check: '確認・手続き',
  move: '移動',
  rhythm: '生活リズム',
  study: '学習',
  shopping: '買い物',
  game: 'ゲーム',
  other: 'その他',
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
  const meta = (r.meta && typeof r.meta === 'object') ? r.meta : {};
  return {
    device: r.device ?? null,
    source: r.source ?? null,
    kind: typeof r.kind === 'string' && r.kind ? r.kind : 'foreground',
    start_ms: startMs,
    end_ms: endMs,
    app: typeof r.app === 'string' && r.app ? r.app : null,
    title: typeof r.title === 'string' && r.title ? r.title : null,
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
 * Classifies one record/segment by regex rules.
 * Field order project > domain > app > title; within a field, higher
 * priority first, then array order.
 * @param {!Object} rec Fields project/domain/app/title.
 * @param {!Array<!Object>=} rules Rule array (default DEFAULT_RULES).
 * @return {{category: ?string, rescue: boolean, matched_field: ?string}}
 */
export function classifyRecord(rec, rules = DEFAULT_RULES) {
  for (const field of ['project', 'domain', 'app', 'title']) {
    const value = rec[field];
    if (!value) continue;
    const fieldRules = rules
        .filter((rule) => rule.field === field)
        .sort((a, b) => (b.priority || 0) - (a.priority || 0));
    for (const rule of fieldRules) {
      const re = rule.pattern instanceof RegExp ?
          rule.pattern : new RegExp(rule.pattern, 'i');
      if (re.test(value)) {
        return {
          category: rule.category,
          rescue: Boolean(rule.rescue),
          matched_field: field,
        };
      }
    }
  }
  return {category: null, rescue: false, matched_field: null};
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
    titles: r.title ? [r.title] : [],
    // Media-session detail layer: playing titles, shown on the
    // calendar block like the Claude Code prompt head.
    media_titles: (r.meta && r.meta.source === 'media-session' && r.title) ?
      [r.title] : [],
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
    intervals: [[r.start_ms, r.end_ms]],
    flood_ms: 0,
    detours: [],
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
 * semantically merged with neighbours, and detours are not folded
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
    if (last && identityKey(last) === identityKey(seg)) {
      const gapMs = seg.start_ms - last.end_ms;
      const gapKind = classifyGap(last.end_ms, seg.start_ms, gapMarkers);
      if (mergeAllowed(gapMs, gapKind, opts)) {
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
        last.passive = last.passive && seg.passive;
        continue;
      }
    }
    out.push(seg);
  }
  return out;
}

/**
 * Copies titles/media titles from one segment into another.
 * @param {!Object} dst
 * @param {!Object} src
 */
function mergeTitles(dst, src) {
  for (const t of src.titles || []) {
    if (!dst.titles.includes(t)) dst.titles.push(t);
  }
  for (const t of src.media_titles || []) {
    if (!dst.media_titles.includes(t)) dst.media_titles.push(t);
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
    category: seg.category ?? null,
    start_ms: seg.start_ms,
    end_ms: seg.end_ms,
    active_ms: activeMs(seg),
    detour_candidate: false,
  };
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
    if (mid && next && !isIndependentEdge(cur, opts) &&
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
    const isShort = block.end_ms - block.start_ms < opts.detourMaxMs;
    const prev = out[out.length - 1];
    if (isShort && prev && !isIndependentEdge(prev, opts) &&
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
    if (isShort && next && !isIndependentEdge(next, opts) &&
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
 * Step 4c: semantic merge (2026-12-18, supersedes one-app-one-block
 * for the calendar): adjacent blocks whose activity category is the
 * same merge across gaps up to categoryMergeGapMs, so a stretch of
 * e.g. browsing across Edge and Google search reads as one event.
 * Constituents are kept in `parts` for the description; detail is
 * not lost. Unclassified blocks never merge semantically. The gap
 * cap keeps sleep-separated stretches apart.
 * @param {!Array<!Object>} blocks Sorted blocks.
 * @param {!Object} opts
 * @return {!Array<!Object>}
 */
function semanticMerge(blocks, opts, gapMarkers = []) {
  // Absorb a short intervening block between two same-category
  // blocks (Slack -> Gmail 2min -> Slack reads as one stretch).
  const absorbed = [];
  for (let i = 0; i < blocks.length; i++) {
    const prev = absorbed[absorbed.length - 1];
    const cur = blocks[i];
    const next = blocks[i + 1];
    if (prev && next && prev.category && prev.category === next.category &&
        !isIndependentEdge(prev, opts) && !isIndependentEdge(next, opts) &&
        !isIndependentEdge(cur, opts) &&
        !BOUNDARY_CATEGORIES.has(cur.category) &&
        cur.category !== prev.category &&
        activeMs(cur) < 5 * 60_000 &&
        next.start_ms - prev.end_ms <= 30 * 60_000) {
      prev.detours.push(detourNote(cur), ...cur.detours);
      prev.end_ms = Math.max(prev.end_ms, cur.end_ms);
      continue;
    }
    absorbed.push(cur);
  }
  blocks = absorbed;
  const out = [];
  for (const block of blocks) {
    const last = out[out.length - 1];
    if (last && last.category && block.category &&
        !isIndependentEdge(last, opts) && !isIndependentEdge(block, opts) &&
        last.category === block.category &&
        block.start_ms - last.end_ms <= opts.categoryMergeGapMs &&
        block.start_ms - last.end_ms > -opts.categoryMergeGapMs &&
        !['afk', 'sleep', 'screen_off'].includes(
            classifyGap(last.end_ms, block.start_ms, gapMarkers))) {
      last.end_ms = Math.max(last.end_ms, block.end_ms);
      last.intervals.push(...block.intervals);
      last.flood_ms += block.flood_ms || 0;
      last.detours.push(...block.detours);
      mergeTitles(last, block);
      if (!last.project && block.project) last.project = block.project;
      last.parts.push(...(block.parts || [partOf(block)]));
      last.passive = last.passive && block.passive;
      continue;
    }
    block.parts = block.parts || [partOf(block)];
    out.push(block);
  }
  return out;
}

/**
 * Categories that bound a stretch of life rather than interleaving
 * with work: personal contact, watching, movement and rhythm are
 * never absorbed into a neighbouring work sphere (2026-12-18 data:
 * Bumble folded into Slack, bus checks labelled generic life).
 */
const BOUNDARY_CATEGORIES = new Set(
    ['personal', 'watching', 'move', 'rhythm']);
/** Categories that interleave inside one work sphere. */
const SPHERE_CATEGORIES = new Set(
    ['making', 'dialogue', 'research', 'lab', 'check', 'study']);

/**
 * Step 4d: work-sphere merge. Real days interleave lab contact,
 * docs, search, AI dialogue and mail checks inside one stretch
 * (2026-12-18 12:09-13:51); category boundaries there are not life
 * boundaries. Adjacent sphere blocks merge across a gap <= 15min
 * when at least one side is a short interleaving piece (<10min
 * active) — two long stretches of different kinds stay separate.
 * Protected Edge and boundary categories break the sphere. The
 * merged category is the dominant one by active time; parts keep
 * the constituents for the description.
 * @param {!Array<!Object>} blocks
 * @param {!Object} opts
 * @param {!Array<!Object>} gapMarkers
 * @return {!Array<!Object>}
 */
function sphereMerge(blocks, opts, gapMarkers = []) {
  const out = [];
  for (const block of blocks) {
    const last = out[out.length - 1];
    const gap = last ? block.start_ms - last.end_ms : Infinity;
    if (last && SPHERE_CATEGORIES.has(last.category) &&
        SPHERE_CATEGORIES.has(block.category) &&
        !isIndependentEdge(last, opts) && !isIndependentEdge(block, opts) &&
        gap <= 15 * 60_000 && gap > -15 * 60_000 &&
        Math.min(activeMs(last), activeMs(block)) < 10 * 60_000 &&
        block.end_ms - last.start_ms <= 3 * 3600_000 &&
        !['afk', 'sleep', 'screen_off'].includes(
            classifyGap(last.end_ms, block.start_ms, gapMarkers))) {
      const dominant = activeMs(block) > activeMs(last) ? block : last;
      last.category = dominant.category;
      last.app = dominant.app;
      if (!last.project && block.project) last.project = block.project;
      last.end_ms = Math.max(last.end_ms, block.end_ms);
      last.intervals.push(...block.intervals);
      last.flood_ms += block.flood_ms || 0;
      last.detours.push(...block.detours);
      mergeTitles(last, block);
      last.parts.push(...(block.parts || [partOf(block)]));
      last.passive = last.passive && block.passive;
      continue;
    }
    block.parts = block.parts || [partOf(block)];
    out.push(block);
  }
  return out;
}

/**
 * Constituent summary of one pre-merge block for descriptions.
 * @param {!Object} seg
 * @return {!Object}
 */
function partOf(seg) {
  return {
    app: seg.app,
    domain: seg.domain,
    start_ms: seg.start_ms,
    end_ms: seg.end_ms,
    active_ms: activeMs(seg),
    detail: seg.project ||
        (seg.media_titles || []).find((t) => t) ||
        (seg.app === 'Claude Code' ?
          (seg.titles || []).find((t) => t) : null) ||
        seg.domain || null,
  };
}

/**
 * Dominant category by active time among blocks overlapping a window.
 * @param {!Array<!Object>} blocks
 * @param {number} windowStart
 * @param {number} windowEnd
 * @return {?string}
 */
function dominantCategory(blocks, windowStart, windowEnd) {
  const totals = new Map();
  for (const b of blocks) {
    if (!b.category) continue;
    const overlap = Math.min(b.end_ms, windowEnd) -
        Math.max(b.start_ms, windowStart);
    if (overlap > 0) {
      totals.set(b.category, (totals.get(b.category) || 0) + overlap);
    }
  }
  let best = null;
  let bestMs = 0;
  for (const [category, ms] of totals) {
    if (ms > bestMs) {
      best = category;
      bestMs = ms;
    }
  }
  return best;
}

/**
 * Steps 5-6: session/sphere boundaries and detour-candidate flags,
 * applied in place on the final block list.
 * @param {!Array<!Object>} blocks Sorted final blocks.
 * @param {!Array<!Object>} gapMarkers
 * @param {!Object} opts
 */
function annotateBlocks(blocks, gapMarkers, opts) {
  let sessionIndex = 0;
  let sphereIndex = 0;
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    const prev = blocks[i - 1];
    const gapMs = prev ? block.start_ms - prev.end_ms : null;
    block.gap_before_ms = gapMs;
    block.gap_before_kind = prev ?
        classifyGap(prev.end_ms, block.start_ms, gapMarkers) : null;
    block.is_session_start = !prev || gapMs > opts.sessionGapMs;
    block.is_sphere_start = !prev || gapMs > opts.sphereGapMs;
    if (prev && block.is_session_start) sessionIndex++;
    if (prev && block.is_sphere_start) sphereIndex++;
    block.session_index = sessionIndex;
    block.sphere_index = sphereIndex;
    block.detour_candidate = false;
    block.anchor_category = null;
  }
  // A-B-A with B independent (>= detourMaxMs): candidate when B's
  // category differs from the anchor (dominant category of the
  // preceding anchorWindowMs) and no rescue rule exempted B.
  for (let i = 1; i + 1 < blocks.length; i++) {
    const a = blocks[i - 1];
    const b = blocks[i];
    const a2 = blocks[i + 1];
    if (identityKey(a) !== identityKey(a2)) continue;
    if (identityKey(a) === identityKey(b)) continue;
    const anchor = dominantCategory(
        blocks.slice(0, i), b.start_ms - opts.anchorWindowMs, b.start_ms);
    b.anchor_category = anchor;
    if (anchor && b.category && b.category !== anchor && !b.rescue) {
      b.detour_candidate = true;
    }
  }
  // Folded detour notes inside an A-B-A block are candidates under
  // the same anchor rule.
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    for (const note of block.detours) {
      const anchor = dominantCategory(
          blocks.slice(0, i + 1),
          note.start_ms - opts.anchorWindowMs, note.start_ms);
      if (anchor && note.category && note.category !== anchor) {
        note.detour_candidate = true;
        note.anchor_category = anchor;
      }
    }
  }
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
    title: seg.title,
    titles: seg.titles.slice(0, 20),
    media_titles: (seg.media_titles || []).slice(0, 20),
    domain: seg.domain,
    project: seg.project,
    category: seg.category ?? null,
    start_ms: seg.start_ms,
    end_ms: seg.end_ms,
    start: new Date(seg.start_ms).toISOString(),
    end: new Date(seg.end_ms).toISOString(),
    span_ms: seg.end_ms - seg.start_ms,
    active_ms: active,
    passive: Boolean(seg.passive),
    detour_ms: detourMs,
    detours: seg.detours,
    parts: (seg.parts || []).slice(0, 30),
    detail: seg.project ||
        (seg.media_titles || []).find((t) => t) ||
        (seg.app === 'Claude Code' ?
          (seg.titles || []).find((t) => t) : null) ||
        seg.domain || null,
    gap_before_ms: seg.gap_before_ms ?? null,
    gap_before_kind: seg.gap_before_kind ?? null,
    session_index: seg.session_index ?? 0,
    sphere_index: seg.sphere_index ?? 0,
    is_session_start: Boolean(seg.is_session_start),
    is_sphere_start: Boolean(seg.is_sphere_start),
    detour_candidate: Boolean(seg.detour_candidate),
    anchor_category: seg.anchor_category ?? null,
  };
}

/**
 * Coverage metric (section 14-1): recorded span / awake estimate.
 * The awake estimate is the window minus known sleep/afk/screen-off
 * time; gaps covered by neither blocks nor known markers are the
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
  const normalized = (records || []).map(normalizeRecord).filter(Boolean)
      .map((r) => isLauncherRecord(r, options) ? {...r, kind: 'home'} : r);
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
  const awakeMs = Math.max(0, windowMs - knownGapMs);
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
    active_ms: blocks.reduce((sum, b) => sum + b.active_ms, 0),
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
 * Main entry: records -> {blocks, coverage}.
 * @param {!Array<!Object>} records Raw records for ONE device.
 * @param {!Object=} options Overrides for DEFAULT_OPTIONS, plus:
 *     rules: classification rule array;
 *     windowStartMs/windowEndMs: coverage window (default: first
 *     record start to last record end).
 * @return {{blocks: !Array<!Object>, coverage: !Object}}
 */
export function makeBlocks(records, options = {}) {
  const opts = {...DEFAULT_OPTIONS, ...options};
  const rules = options.rules || DEFAULT_RULES;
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
    const key = [r.kind, r.app, r.title, r.domain, r.start_ms, r.end_ms]
        .join('|');
    if (!seen.has(key)) {
      seen.add(key);
      deduped.push(r);
    }
  }
  deduped.sort((a, b) => a.start_ms - b.start_ms || a.end_ms - b.end_ms);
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
  const lastForegroundBySource = new Map();
  for (const r of deduped) {
    if (r.kind !== 'foreground' || r.passive) continue;
    const prev = lastForegroundBySource.get(r.source);
    if (prev && prev.end_ms > r.start_ms && r.start_ms > prev.start_ms) {
      prev.end_ms = r.start_ms;
    }
    lastForegroundBySource.set(r.source, r);
  }
  // Launcher = base layer: reclassify as 'home' gap markers so they
  // form no block, gaps read as home (not unknown), and merges
  // across them obey the distance cap.
  for (let i = 0; i < deduped.length; i++) {
    if (isLauncherRecord(deduped[i], opts)) {
      deduped[i] = {...deduped[i], kind: 'home'};
    }
  }
  const gapMarkers = deduped.filter((r) => GAP_KINDS.has(r.kind));
  const activity = deduped.filter((r) => !GAP_KINDS.has(r.kind) && r.app);

  // 1. heartbeat merge + flood.
  let segments = heartbeatMerge(activity, opts);
  // 2. AFK trim.
  segments = afkTrim(segments, gapMarkers, opts);
  segments.sort((a, b) => a.start_ms - b.start_ms);
  // 3. classification.
  for (const seg of segments) {
    const {category, rescue} = classifyRecord(seg, rules);
    seg.category = (seg.media_titles || []).length ? 'watching' : category;
    seg.rescue = rescue;
  }
  // 4. noise drop, same-app merge, detour folding. Merge/fold can
  // create new same-app adjacencies, so run merge once more after.
  segments = mergeSameApp(segments, gapMarkers, opts);
  segments = segments.filter(
      (seg) => seg.end_ms - seg.start_ms > opts.noiseMs);
  segments = foldDetours(segments, gapMarkers, opts);
  segments = mergeSameApp(segments, gapMarkers, opts);
  segments = semanticMerge(segments, opts, gapMarkers);
  segments = sphereMerge(segments, opts, gapMarkers);
  segments.sort((a, b) => a.start_ms - b.start_ms);
  // 5-6. sessions + detour candidates.
  annotateBlocks(segments, gapMarkers, opts);
  const blocks = segments.map(toBlock);

  const windowStartMs = options.windowStartMs ??
      (deduped.length ? deduped[0].start_ms : 0);
  const windowEndMs = options.windowEndMs ??
      (deduped.length ?
        Math.max(...deduped.map((r) => r.end_ms)) : windowStartMs);
  const coverage = computeCoverage(
      blocks, deduped, windowStartMs, windowEndMs, opts);
  return {blocks, coverage};
}
