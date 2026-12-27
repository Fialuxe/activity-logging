// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Tests for calendar.js with a mocked fetch: disabled
 * configuration (no network, no fake writes), enabled sync (token exchange,
 * list by marker, insert/delete/keep diff), the 40-insert split limit, and the
 * section 14-5 description rules.
 */

import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  calendarConfig, resolveCalendarId, syncBlocksToCalendar,
  eventBodyForBlock, formatDurationJa, formatConfidence, blockKey,
  MAX_INSERTS_PER_RUN,
} from '../calendar.js';
import {makeBlocks} from '../blocks.js';

const MIN = 60_000;
const T0 = Date.parse('2026-12-17T09:00:00+09:00');
const DATE = '2026-12-17';

const ENABLED_ENV = {
  GOOGLE_CLIENT_ID: 'client-id-for-tests',
  GOOGLE_CLIENT_SECRET: 'client-secret-for-tests',
  GOOGLE_REFRESH_TOKEN: 'refresh-token-for-tests',
  CALENDAR_IDS: JSON.stringify({
    pc: 'pc-cal@group.calendar.google.com',
    smartphone: 'phone-cal@group.calendar.google.com',
  }),
};

/**
 * Builds a block object in blocks.js output shape.
 * @param {number} startMin
 * @param {number} durMin
 * @param {string} app
 * @param {!Object=} extra
 * @return {!Object}
 */
function block(startMin, durMin, app, extra = {}) {
  return {
    app,
    title: 'Secret window title',
    titles: ['Secret window title'],
    domain: null, project: null, category: null,
    start_ms: T0 + startMin * MIN,
    end_ms: T0 + (startMin + durMin) * MIN,
    span_ms: durMin * MIN,
    active_ms: durMin * MIN,
    detours: [], detour_candidate: false,
    ...extra,
  };
}

/**
 * Mock Google fetch: token endpoint + calendar list/insert/delete,
 * backed by an in-memory event store the test can inspect.
 * @param {!Array<!Object>=} existingEvents
 * @return {{fetchFn: function, calls: !Array<!Object>,
 *     events: !Map<string, !Object>}}
 */
function makeGoogleMock(existingEvents = []) {
  const events = new Map(existingEvents.map((e) => [e.id, e]));
  const calls = [];
  let nextId = 1;
  const fetchFn = async (url, init = {}) => {
    const method = init.method || 'GET';
    calls.push({url: String(url), method, body: init.body});
    if (String(url).startsWith('https://oauth2.googleapis.com/token')) {
      return Response.json({access_token: 'access-for-tests',
        expires_in: 3600});
    }
    if (method === 'GET') {
      return Response.json({items: [...events.values()]});
    }
    if (method === 'POST') {
      const id = 'event-' + nextId++;
      const body = JSON.parse(init.body);
      // Google Calendar stores event times at second precision;
      // reproduce the truncation so millisecond block times cannot
      // silently pass diff matching in tests while failing live.
      for (const edge of ['start', 'end']) {
        const ms = Date.parse(body[edge].dateTime);
        body[edge] = {...body[edge],
          dateTime: new Date(Math.floor(ms / 1000) * 1000).toISOString()};
      }
      events.set(id, {id, ...body});
      return Response.json({id});
    }
    if (method === 'PATCH') {
      const id = decodeURIComponent(String(url).split('/').pop());
      if (!events.has(id)) return new Response(null, {status: 404});
      events.set(id, {...events.get(id), ...JSON.parse(init.body)});
      return Response.json({id});
    }
    if (method === 'DELETE') {
      const id = decodeURIComponent(String(url).split('/').pop());
      events.delete(id);
      return new Response(null, {status: 204});
    }
    return new Response(null, {status: 405});
  };
  return {fetchFn, calls, events};
}

test('disabled when config absent: no fetch, no fake writes', async () => {
  let fetchCalled = false;
  const result = await syncBlocksToCalendar(
      {}, 'win-home', DATE, [block(0, 30, 'Unity')], {
        fetchFn: async () => {
          fetchCalled = true;
          throw new Error('must not be called');
        },
      });
  assert.equal(result.enabled, false);
  assert.match(result.reason, /calendar_not_configured/);
  assert.equal(result.inserted.length, 0);
  assert.equal(fetchCalled, false);
  assert.equal(calendarConfig({}).enabled, false);
  assert.equal(calendarConfig(ENABLED_ENV).enabled, true);
});

test('resolveCalendarId: group defaults, DEVICE_GROUPS, direct id',
    () => {
      assert.equal(resolveCalendarId(ENABLED_ENV, 'win-home'),
          'pc-cal@group.calendar.google.com');
      assert.equal(resolveCalendarId(ENABLED_ENV, 'android'),
          'phone-cal@group.calendar.google.com');
      const custom = {
        ...ENABLED_ENV,
        CALENDAR_IDS: JSON.stringify({work: 'work-cal', 'win-home': 'direct'}),
        DEVICE_GROUPS: JSON.stringify({'mac-home': 'work'}),
      };
      assert.equal(resolveCalendarId(custom, 'win-home'), 'direct');
      assert.equal(resolveCalendarId(custom, 'mac-home'), 'work-cal');
      assert.equal(resolveCalendarId(custom, 'unknown-device'), null);
    });

test('enabled sync inserts blocks with marker + active time, and ' +
    'never writes window title text (14-5)', async () => {
  const mock = makeGoogleMock();
  const blocks = [
    block(0, 60, 'Unity', {
      span_ms: 70 * MIN, active_ms: 55 * MIN, category: 'unity',
      detours: [{app: 'Chrome', domain: 'amazon.co.jp',
        start_ms: T0 + 20 * MIN, end_ms: T0 + 21 * MIN,
        active_ms: 1 * MIN, detour_candidate: true}],
    }),
    block(70, 10, 'Slack'),
  ];
  const result = await syncBlocksToCalendar(
      ENABLED_ENV, 'win-home', DATE, blocks, {fetchFn: mock.fetchFn});
  assert.equal(result.enabled, true);
  assert.equal(result.inserted.length, 2);
  assert.equal(result.remaining_inserts, 0);
  // Token exchange happened exactly once.
  assert.equal(mock.calls.filter(
      (c) => c.url.includes('oauth2.googleapis.com')).length, 1);
  // List was scoped by the private extended property marker.
  const listCall = mock.calls.find((c) => c.method === 'GET');
  assert.ok(decodeURIComponent(listCall.url).includes(
      'activityLogMarker=activity-log:win-home:2026-12-17'));
  const [unityEvent] = [...mock.events.values()];
  assert.equal(unityEvent.summary, '09:00–10:00（60分）Unity');
  assert.match(unityEvent.description, /09:00–10:00（60分）Unity/);
  assert.match(unityEvent.description, /09:20 amazon\.co\.jp 1分/);
  assert.match(unityEvent.description,
      /activity-log:win-home:2026-12-17/);
  assert.ok(!unityEvent.description.includes('Secret window title'));
  assert.equal(
      unityEvent.extendedProperties.private.activityLogMarker,
      'activity-log:win-home:2026-12-17');
});

test('re-sync keeps unchanged events and deletes stale ones', async () => {
  const mock = makeGoogleMock();
  const blocks = [block(0, 30, 'Unity'), block(30, 10, 'Slack')];
  await syncBlocksToCalendar(
      ENABLED_ENV, 'win-home', DATE, blocks, {fetchFn: mock.fetchFn});
  assert.equal(mock.events.size, 2);
  // Second run, same blocks: all kept, nothing inserted/deleted.
  const again = await syncBlocksToCalendar(
      ENABLED_ENV, 'win-home', DATE, blocks, {fetchFn: mock.fetchFn});
  assert.equal(again.kept.length, 2);
  assert.equal(again.inserted.length, 0);
  assert.equal(again.deleted.length, 0);
  // Third run, Slack gone and Unity longer: one update, one delete.
  const changed = [block(0, 45, 'Unity')];
  const third = await syncBlocksToCalendar(
      ENABLED_ENV, 'win-home', DATE, changed, {fetchFn: mock.fetchFn});
  assert.equal(third.updated.length, 1);
  assert.equal(third.deleted.length, 1);
  assert.equal(third.inserted.length, 0);
  assert.equal(mock.events.size, 1);
});

test('split limit: at most 40 inserts per run, remainder reported ' +
    'and inserted by the next run', async () => {
  const mock = makeGoogleMock();
  const blocks = Array.from({length: 90}, (_, i) =>
    block(i * 10, 5, 'App' + i));
  const first = await syncBlocksToCalendar(
      ENABLED_ENV, 'win-home', DATE, blocks, {fetchFn: mock.fetchFn});
  assert.equal(first.inserted.length, MAX_INSERTS_PER_RUN);
  assert.equal(first.remaining_inserts, 50);
  const second = await syncBlocksToCalendar(
      ENABLED_ENV, 'win-home', DATE, blocks, {fetchFn: mock.fetchFn});
  assert.equal(second.kept.length, 40);
  assert.equal(second.inserted.length, 40);
  assert.equal(second.remaining_inserts, 10);
  const third = await syncBlocksToCalendar(
      ENABLED_ENV, 'win-home', DATE, blocks, {fetchFn: mock.fetchFn});
  assert.equal(third.inserted.length, 10);
  assert.equal(third.remaining_inserts, 0);
  assert.equal(mock.events.size, 90);
});

test('eventBodyForBlock: description carries active, detour notes, ' +
    'candidate label; formatDurationJa', () => {
  const body = eventBodyForBlock('win-home', DATE, block(0, 30, 'Chrome', {
    active_ms: 90_000, span_ms: 30 * MIN, detour_candidate: true,
  }));
  assert.match(body.description, /09:00–09:30（30分）Chrome/);
  assert.equal(formatDurationJa(45_000), '45秒');
  assert.equal(formatDurationJa(60_000), '1分');
  assert.equal(formatDurationJa(62 * MIN), '62分');
});

test('diff sync: unchanged day performs zero calendar writes',
    async () => {
      const mock = makeGoogleMock();
      const blocks = [block(0, 30, 'Unity'), block(30, 10, 'Slack'),
        block(60, 20, 'Chrome')];
      await syncBlocksToCalendar(
          ENABLED_ENV, 'win-home', DATE, blocks, {fetchFn: mock.fetchFn});
      const mutationsBefore = mock.calls.filter(
          (c) => c.method === 'POST' &&
              !c.url.includes('oauth2.googleapis.com') ||
              ['DELETE', 'PATCH'].includes(c.method)).length;
      // Recompute the identical day (nightly cron re-run): the diff
      // must find everything kept and write nothing at all — no
      // delete-all/reinsert power algorithm.
      const again = await syncBlocksToCalendar(
          ENABLED_ENV, 'win-home', DATE, blocks, {fetchFn: mock.fetchFn});
      const mutationsAfter = mock.calls.filter(
          (c) => c.method === 'POST' &&
              !c.url.includes('oauth2.googleapis.com') ||
              ['DELETE', 'PATCH'].includes(c.method)).length;
      assert.equal(again.kept.length, 3);
      assert.equal(again.inserted.length, 0);
      assert.equal(again.deleted.length, 0);
      assert.equal(mutationsAfter, mutationsBefore);
      // One changed block: exactly one write, updated in place.
      const changed = [block(0, 30, 'Unity'), block(30, 15, 'Slack'),
        block(60, 20, 'Chrome')];
      const third = await syncBlocksToCalendar(
          ENABLED_ENV, 'win-home', DATE, changed, {fetchFn: mock.fetchFn});
      assert.equal(third.kept.length, 2);
      assert.equal(third.updated.length, 1);
      assert.equal(third.inserted.length, 0);
      assert.equal(third.deleted.length, 0);
    });

test('eventBodyForBlock: video title in description, not summary', () => {
  const body = eventBodyForBlock('android', DATE, block(0, 30, 'Edge', {
    media_titles: ['Some Video'],
    media_plays: [
      {app: 'Edge', title: 'Second', start_ms: T0 + 10 * MIN,
        end_ms: T0 + 20 * MIN},
      {app: 'Edge', title: 'Some Video', start_ms: T0,
        end_ms: T0 + 10 * MIN},
    ],
  }));
  assert.equal(body.summary, '09:00–09:30（30分）Edge');
  assert.ok(body.description.indexOf('Some Video') <
      body.description.indexOf('Second'));
  assert.ok(!body.description.includes('Secret window title'));
});

test('regression: millisecond block times re-sync as kept, ' +
    'duplicates are deleted', async () => {
  const mock = makeGoogleMock();
  // Real blocks carry millisecond start/end (session timestamps).
  const blocks = [
    block(0, 55, 'Edge', {
      start_ms: T0 + 13 * MIN + 48_123,
      end_ms: T0 + 68 * MIN + 33_456,
      span_ms: 55 * MIN, active_ms: 55 * MIN,
    }),
    block(90, 10, 'Slack', {
      start_ms: T0 + 90 * MIN + 999,
      end_ms: T0 + 100 * MIN + 1,
    }),
  ];
  await syncBlocksToCalendar(
      ENABLED_ENV, 'android', DATE, blocks, {fetchFn: mock.fetchFn});
  assert.equal(mock.events.size, 2);
  // Unchanged re-run: everything kept, zero writes. Before the
  // second-precision fix this deleted and re-inserted the day.
  const again = await syncBlocksToCalendar(
      ENABLED_ENV, 'android', DATE, blocks, {fetchFn: mock.fetchFn});
  assert.equal(again.kept.length, 2);
  assert.equal(again.inserted.length, 0);
  assert.equal(again.deleted.length, 0);
  // A duplicate copy of one event (accumulated by the old bug) is
  // deleted, the original kept, nothing inserted.
  const [first] = [...mock.events.values()];
  mock.events.set('dup-1', {...first, id: 'dup-1'});
  const deduped = await syncBlocksToCalendar(
      ENABLED_ENV, 'android', DATE, blocks, {fetchFn: mock.fetchFn});
  assert.equal(deduped.kept.length, 2);
  assert.equal(deduped.inserted.length, 0);
  assert.deepEqual(deduped.deleted, ['dup-1']);
  assert.equal(mock.events.size, 2);
});

test('regression: legacy millisecond block key is kept by content',
    async () => {
      const blocks = [block(0, 30, 'Edge', {
        start_ms: T0 + 123, end_ms: T0 + 30 * MIN + 456,
      })];
      const body = eventBodyForBlock('android', DATE, blocks[0]);
      // Event as written before the fix: ms key, second-truncated
      // stored times.
      const legacy = {
        id: 'legacy-1', ...body,
        extendedProperties: {private: {
          activityLogMarker: 'activity-log:android:' + DATE,
          activityLogBlockKey:
              `android:${DATE}:${blocks[0].start_ms}:Edge`,
        }},
      };
      const mock = makeGoogleMock([legacy]);
      const result = await syncBlocksToCalendar(
          ENABLED_ENV, 'android', DATE, blocks, {fetchFn: mock.fetchFn});
      assert.equal(result.kept.length, 1);
      assert.equal(result.inserted.length, 0);
      assert.equal(result.deleted.length, 0);
    });

test('title importance: weak Claude/media/message outranks detail', () => {
  const edge = eventBodyForBlock('android', DATE, block(0, 60, 'Edge', {
    detours: [{app: 'Claude Code', title: 'ship it',
      active_ms: 1 * MIN, detour_candidate: false}],
  }));
  assert.equal(edge.summary, '09:00–10:00（60分）Edge / ship it');
  const pay = eventBodyForBlock('android', DATE, block(0, 60, 'Chrome', {
    domain: 'example.com',
    detours: [{app: 'PayPay', active_ms: 30_000,
      detour_candidate: false}],
  }));
  assert.equal(pay.summary, '09:00–10:00（60分）example.com / Secret window title');
  const plain = eventBodyForBlock('android', DATE, block(0, 60, 'Edge'));
  assert.equal(plain.summary, '09:00–10:00（60分）Edge');
  assert.equal(plain.colorId, '7');
  assert.notEqual(eventBodyForBlock('android', DATE,
      block(0, 60, 'Muse')).colorId, '1');
});

test('Muse keeps distinct purple, overriding cluster colour', () => {
  // Genre is mixed: not Social・Work green, even if the
  // block carries that cluster; round-trips included.
  assert.equal(eventBodyForBlock('android', DATE,
      block(0, 60, 'Muse', {cluster: 'Social・Work'})).colorId, '3');
  assert.equal(eventBodyForBlock('android', DATE,
      block(0, 60, 'Muse ⇄ Calendar',
          {cluster: 'Social・Work'})).colorId, '3');
  // Personal no longer shares Muse purple.
  assert.equal(eventBodyForBlock('android', DATE,
      block(0, 60, 'LINE', {cluster: 'Personal'})).colorId, '4');
  assert.equal(eventBodyForBlock('android', DATE,
      block(0, 60, 'Slack', {cluster: 'Social・Work'})).colorId, '10');
});

test('eventBodyForBlock: Claude directory after ~/ on title surface',
    () => {
  const body = eventBodyForBlock('mac-home', DATE,
      block(0, 45, 'Claude Code', {
        titles: ['表示を直して'],
        project: 'activity-logging',
        context: {
          cwd: '/Users/u/activity-logging',
          prompts: ['表示を直して', 'テストも足して'],
          prompt_count: 2,
          tools: {Edit: 3, Bash: 1},
          files: ['blocks.js', 'calendar.js'],
          commands: ['node --test'],
        },
      }));
  assert.equal(body.summary,
      '09:00–09:45（45分）Claude Code / activity-logging — 表示を直して');
  assert.doesNotMatch(body.description,
      /作業ディレクトリ|触ったファイル|ツール:|コマンド:|node --test/);
});

test('Claude title: directory alone when prompt trivial/absent', () => {
  const trivial = eventBodyForBlock('mac-home', DATE,
      block(0, 45, 'Claude Code', {
        title: null, titles: ['/exit'],
        context: {cwd: '~/work/app', prompts: [], files: []},
      }));
  assert.equal(trivial.summary, '09:00–09:45（45分）Claude Code / app');
  const home = eventBodyForBlock('mac-home', DATE,
      block(0, 45, 'Claude Code', {
        title: null, titles: [],
        context: {cwd: '/Users/u', prompts: [], files: []},
      }));
  assert.equal(home.summary, '09:00–09:45（45分）Claude Code / ~');
  const noCwd = eventBodyForBlock('mac-home', DATE,
      block(0, 45, 'Claude Code', {titles: ['表示を直して']}));
  assert.equal(noCwd.summary, '09:00–09:45（45分）Claude Code — 表示を直して');
  const legacy = eventBodyForBlock('mac-home', DATE,
      block(0, 45, 'Claude Code', {
        titles: ['表示を直して'], project: 'activity-logging',
      }));
  assert.equal(legacy.summary,
      '09:00–09:45（45分）Claude Code / activity-logging — 表示を直して');
});

test('Claude empty/injected title still shows project, not src', () => {
  // Automated flood shape (2026-12-22): many tiny sessions merged
  // into one long block with no substantive title. The summary
  // must still name the project.
  const empty = eventBodyForBlock('mac-home', DATE,
      block(0, 201, 'Claude Code', {
        title: null, titles: [], project: 'automated-judge',
        context: {cwd: '/Users/u/automated-judge',
          prompts: [], files: []},
      }));
  assert.equal(empty.summary,
      '09:00–12:21（201分）Claude Code / automated-judge');
  // Injected heads are not purpose; a generic subdirectory cwd
  // does not mask the project name.
  const injected = eventBodyForBlock('mac-home', DATE,
      block(0, 45, 'Claude Code', {
        title: '[Subagent hand-back] done',
        titles: ['[Subagent hand-back] done'],
        project: 'activity-logging',
        context: {cwd: '/Users/u/activity-logging/src',
          prompts: ['[Subagent hand-back] done',
            'Your claude.ai usage limit has reset'],
          files: []},
      }));
  assert.equal(injected.summary,
      '09:00–09:45（45分）Claude Code / activity-logging');
  assert.doesNotMatch(injected.summary, /hand-back|usage limit/);
});

test('adult-game titles display as ゲーム in title and timeline', () => {
  const body = eventBodyForBlock('android', DATE,
      block(0, 60, '勉強より、パパ活。', {
        title: null, titles: [],
        timeline: [
          {app: '勉強より、パパ活。', title: null, start_ms: T0,
            active_ms: 50 * MIN},
          {app: 'Muse', title: 'パパ活の話', start_ms: T0,
            active_ms: 10 * MIN},
        ],
      }));
  assert.equal(body.summary, '09:00–10:00（60分）ゲーム');
  assert.doesNotMatch(body.description, /パパ活/);
  assert.match(body.description, /ゲーム 50分/);
  // Configurable list replaces defaults.
  const custom = eventBodyForBlock('android', DATE,
      block(0, 60, 'SecretGame', {title: null, titles: []}),
      {gameKeywords: ['SecretGame']});
  assert.equal(custom.summary, '09:00–10:00（60分）ゲーム');
});

test('long gap before block is labelled by reason', () => {
  const off = eventBodyForBlock('android', DATE,
      block(120, 30, 'Slack', {
        gap_before_ms: 120 * MIN, gap_before_kind: 'screen_off',
      }));
  assert.match(off.description, /^09:00–11:00 画面OFF（2時間）$/m);
  const short = eventBodyForBlock('android', DATE,
      block(120, 30, 'Slack', {
        gap_before_ms: 10 * MIN, gap_before_kind: 'unknown',
      }));
  assert.doesNotMatch(short.description, /画面OFF/);
  const unknown = eventBodyForBlock('android', DATE,
      block(120, 30, 'Slack', {
        gap_before_ms: 60 * MIN, gap_before_kind: 'unknown',
      }));
  assert.match(unknown.description, /記録なし/);
});

import {displayTimes} from '../calendar.js';
test('displayTimes: minute rounding + overlap shift, deterministic', () => {
  const blocks = [
    block(0, 30, 'Slack'), block(0, 30, 'LINE'), block(0, 30, 'Edge'),
  ];
  const out = displayTimes(blocks);
  assert.deepEqual(out.map((b) => b.app), ['Edge', 'LINE', 'Slack']);
  const starts = out.map((b) => b.display_start_ms);
  assert.equal(new Set(starts).size, 3);
  assert.equal(starts[1] - starts[0], 60_000);
  assert.equal(starts[2] - starts[0], 120_000);
  assert.deepEqual(displayTimes(blocks), out);
});

test('description constituents are a chronological mini-timeline',
    () => {
      const body = eventBodyForBlock('android', DATE, block(0, 30, 'Muse', {
        timeline: [
          {app: 'Muse', start_ms: T0, end_ms: T0 + 10 * MIN,
            active_ms: 10 * MIN, detour: false},
          {app: 'Amazon Alexa', start_ms: T0 + 10 * MIN,
            end_ms: T0 + 11 * MIN, active_ms: 1 * MIN, detour: true},
          {app: 'Muse', start_ms: T0 + 11 * MIN,
            end_ms: T0 + 30 * MIN, active_ms: 19 * MIN, detour: false},
        ],
        detours: [{app: 'Amazon Alexa', start_ms: T0 + 10 * MIN,
          active_ms: 1 * MIN, detour_candidate: false}],
      }));
      const lines = body.description.split('\n');
      const timeline = lines.filter((l) => /^\d{2}:\d{2} /.test(l));
      assert.deepEqual(timeline, [
        '09:00 Muse 10分',
        '09:10 Amazon Alexa 1分',
        '09:11 Muse 19分',
      ]);
      assert.equal(body.summary, '09:00–09:30（30分）Muse');
    });

test('user memo survives rewrite and repeated sync', async () => {
  const mock = makeGoogleMock();
  const blocks = [block(0, 30, 'Slack')];
  await syncBlocksToCalendar(
      ENABLED_ENV, 'win-home', DATE, blocks, {fetchFn: mock.fetchFn});
  let [event] = [...mock.events.values()];
  assert.match(event.description, /--\nmeta:\nactivity-log:win-home:2026-12-17\n--\nmemo:\n$/);
  // User writes a memo in Google Calendar.
  event.description = event.description + '会議メモ: 次回までに資料';
  // Same blocks again: kept, memo untouched, no writes.
  const again = await syncBlocksToCalendar(
      ENABLED_ENV, 'win-home', DATE, blocks, {fetchFn: mock.fetchFn});
  assert.equal(again.kept.length, 1);
  assert.equal(again.inserted.length, 0);
  assert.equal(again.deleted.length, 0);
  // Block changes (active time): rewrite carries the memo over.
  const changed = [block(0, 25, 'Slack', {active_ms: 25 * MIN})];
  const third = await syncBlocksToCalendar(
      ENABLED_ENV, 'win-home', DATE, changed, {fetchFn: mock.fetchFn});
  assert.equal(third.updated.length, 1);
  [event] = [...mock.events.values()];
  assert.match(event.description, /（25分）Slack/);
  assert.match(event.description, /--\nmemo:\n会議メモ: 次回までに資料$/);
  // And once more: stable, kept.
  const fourth = await syncBlocksToCalendar(
      ENABLED_ENV, 'win-home', DATE, changed, {fetchFn: mock.fetchFn});
  assert.equal(fourth.kept.length, 1);
  assert.equal(fourth.inserted.length, 0);
  assert.equal(fourth.deleted.length, 0);
});

test('eventBodyForBlock: annotation in machine section, memo kept', () => {
  const body = eventBodyForBlock('android', DATE, block(0, 30, 'Muse', {
    annotations: [{title: '活動記録の表示を相談',
      start_ms: T0, end_ms: T0 + 30 * MIN}],
    memo: '自分のメモ',
  }));
  assert.match(body.description, /Muse — 活動記録の表示を相談/);
  assert.ok(body.description.indexOf('活動記録の表示を相談') <
      body.description.indexOf('--\nmemo:'));
  assert.match(body.description, /--\nmemo:\n自分のメモ$/);
});

test('displayTimes singleLine: smartphone spans never overlap', () => {
  const out = displayTimes(
      [block(0, 30, 'Slack'), block(5, 30, 'LINE'),
        block(10, 30, 'Muse')], {singleLine: true});
  for (let i = 1; i < out.length; i++) {
    assert.ok(out[i].display_start_ms >= out[i - 1].display_end_ms);
  }
});

test('eventBodyForBlock: parallel media marked 並行, round-trip ' +
    'switch count in description', () => {
  const parallel = eventBodyForBlock('android', DATE,
      block(0, 10, 'Muse', {
        parallel_media: [{app: 'Edge', title: 'Some Video',
          start_ms: T0 + MIN, end_ms: T0 + 6 * MIN,
          overlap_ms: 5 * MIN, in_title: true}],
      }));
  assert.equal(parallel.summary, '09:00–09:10（10分）Muse');
  assert.match(parallel.description, /^09:01–09:06 Edge「Some Video」（並行）$/m);
  assert.ok(parallel.description.includes('Some Video'));
  const shortClip = eventBodyForBlock('android', DATE,
      block(0, 20, 'Muse', {
        parallel_media: [{app: 'Edge', title: 'Clip',
          start_ms: T0 + MIN, end_ms: T0 + MIN + 12_000,
          overlap_ms: 12_000, in_title: false}],
        detours: [{app: 'Edge', title: 'Clip',
          media_title: 'Clip', start_ms: T0 + MIN,
          end_ms: T0 + MIN + 12_000, active_ms: 12_000}],
      }));
  assert.equal(shortClip.summary, '09:00–09:20（20分）Muse');
  const trip = eventBodyForBlock('android', DATE,
      block(0, 4, 'Muse ⇄ Calendar', {
        apps: ['Muse', 'Calendar'],
        pattern: {type: 'round-trip',
          apps: ['Muse', 'Calendar'], switches: 4,
          counts: {Muse: 3, Calendar: 2}},
      }));
  assert.equal(trip.summary, '09:00–09:04（4分）Muse ⇄ Calendar');
  assert.match(trip.description, /^09:00–09:04 Muse ⇄ Calendar/m);
  assert.ok(trip.description.includes('4回切替'));
});

test('one-line format: browser where/what/purpose, no excess title', () => {
  const body = eventBodyForBlock('mac-home', DATE, block(0, 3, 'Browser', {
    domain: 'github.com',
    title: 'activity-logging/browser-extension at main · Fialuxe/activity-logging',
    titles: ['activity-logging/browser-extension at main · Fialuxe/activity-logging'],
    context: {cwd: '/Users/u/activity-logging',
      prompts: ['拡張機能の場所確認'], files: ['x.js']},
  }));
  assert.equal(body.summary,
      '09:00–09:03（3分）GitHub / activity-logging — 拡張機能の場所確認');
  assert.doesNotMatch(body.description, /browser-extension at main|触ったファイル/);
});


test('time-first description with meta and memo sections', () => {
  const body = eventBodyForBlock('mac-home', DATE, block(0, 6, 'Claude Code', {
    project: 'activity-logging',
    context: {cwd: '/Users/u/activity-logging', prompts: ['dry-run']},
    gap_before_ms: 19 * MIN, gap_before_kind: 'afk',
    connected_gaps: [
      {start_ms: T0 + 0 * MIN, end_ms: T0 + 2 * MIN, kind: 'afk'},
      {start_ms: T0 + 4 * MIN, end_ms: T0 + 6 * MIN, kind: 'afk'},
    ],
  }));
  // gap_before is suppressed for non-android midnight-adjacent only;
  // here it renders time-first without a label.
  assert.match(body.description,
      /^09:00–09:06（6分）Claude Code \/ activity-logging — dry-run$/m);
  assert.doesNotMatch(body.description, /空白:|接続:/);
  assert.match(body.description,
      /\n--\nmeta:\nactivity-log:mac-home:2026-12-17\n--\nmemo:\n$/);
  const machine = body.description.split('\n--\nmeta:')[0];
  for (const line of machine.split('\n')) {
    assert.match(line, /^\d{2}:\d{2}/, line);
  }
});

test('calendar-presence absence: title, time-first leave/return ' +
    'lines with confidence', () => {
  const cp = (min, type, confidence) => ({
    device: 'android', source: 'calendar-presence', kind: 'event',
    start_ms: T0 + min * MIN, end_ms: T0 + min * MIN,
    app: '予定場所',
    title: type === 'calendar_leave' ? 'たぶん出た' : 'たぶん戻った',
    meta: {event_type: type, calendar_event_ref: 'ev-a',
      event_title: 'IGLS', confidence,
      scheduled_start: T0 + 60 * MIN, scheduled_end: T0 + 150 * MIN},
  });
  const {blocks} = makeBlocks([
    cp(65, 'calendar_leave', 0.8), cp(140, 'calendar_return', 0.9),
  ], {deviceType: 'phone', windowStartMs: T0,
    windowEndMs: T0 + 600 * MIN});
  assert.equal(blocks.length, 1);
  const body = eventBodyForBlock('android', DATE, blocks[0]);
  assert.equal(body.summary, '10:05–11:20（75分）IGLS · 離席');
  assert.equal(body.colorId, '2');
  assert.match(body.description, /^10:00–11:30 予定$/m);
  assert.match(body.description, /^10:05 たぶん出た（確度 80%）$/m);
  assert.match(body.description, /^11:20 たぶん戻った（確度 90%）$/m);
  // Every machine line stays time-first.
  const machine = body.description.split('\n--\nmeta:')[0];
  for (const line of machine.split('\n')) {
    assert.match(line, /^\d{2}:\d{2}/, line);
  }
});

test('unpaired calendar leave description names its end, ' +
    'invents no return', () => {
  const {blocks} = makeBlocks([{
    device: 'android', source: 'calendar-presence', kind: 'event',
    start_ms: T0 + 65 * MIN, end_ms: T0 + 65 * MIN,
    app: '予定場所', title: 'たぶん出た',
    meta: {event_type: 'calendar_leave', calendar_event_ref: 'ev-a',
      event_title: 'IGLS', confidence: 80,
      scheduled_start: T0 + 60 * MIN, scheduled_end: T0 + 150 * MIN},
  }], {deviceType: 'phone', windowStartMs: T0,
    windowEndMs: T0 + 600 * MIN});
  const body = eventBodyForBlock('android', DATE, blocks[0]);
  assert.match(body.description, /^10:05 たぶん出た（確度 80%）$/m);
  assert.match(body.description,
      /^11:30 予定終了まで離席として記録（戻り未検出）$/m);
  assert.doesNotMatch(body.description, /たぶん戻った/);
});

test('unpaired calendar return renders as a point annotation', () => {
  const body = eventBodyForBlock('android', DATE,
      block(0, 120, 'Slack', {
        calendar_presence_notes: [{
          type: 'calendar_return', at_ms: T0 + 60 * MIN,
          calendar_event_ref: 'ev-a', event_title: 'IGLS',
          confidence: 0.75,
        }],
      }));
  assert.match(body.description,
      /^10:00 たぶん戻った（IGLS、確度 75%）$/m);
});

test('formatConfidence and presence block keys', () => {
  assert.equal(formatConfidence(0.8), '80%');
  assert.equal(formatConfidence(80), '80%');
  assert.equal(formatConfidence(1), '100%');
  assert.equal(formatConfidence('high'), 'high');
  assert.equal(formatConfidence(null), null);
  const absence = (ref) => block(60, 60, '予定場所', {
    title: 'IGLS · 離席',
    calendar_presence: {calendar_event_ref: ref},
  });
  assert.notEqual(blockKey('android', DATE, absence('ev-a')),
      blockKey('android', DATE, absence('ev-b')));
});

/** Writes one block, then types a memo into its event. */
async function dayWithMemo(blocks, memoOn, memo) {
  const mock = makeGoogleMock();
  await syncBlocksToCalendar(
      ENABLED_ENV, 'win-home', DATE, blocks, {fetchFn: mock.fetchFn});
  const event = [...mock.events.values()].find(
      (e) => e.summary.includes(memoOn));
  event.description += memo;
  return {mock, event};
}

test('memo survives when recomputation moves its block to another ' +
    'start or app name', async () => {
  const {mock, event} = await dayWithMemo(
      [block(0, 30, 'Slack')], 'Slack', '決定: 金曜に出す');
  const result = await syncBlocksToCalendar(ENABLED_ENV, 'win-home', DATE,
      [block(5, 40, 'Slack, Gmail')], {fetchFn: mock.fetchFn});
  assert.equal(result.updated.length, 1);
  assert.equal(result.inserted.length, 0);
  assert.equal(result.deleted.length, 0);
  assert.equal(mock.events.size, 1);
  const moved = mock.events.get(event.id);
  assert.match(moved.summary, /Slack, Gmail/);
  assert.match(moved.description, /memo:\n決定: 金曜に出す$/);
});

test('memo of an absorbed block is appended to the block that took its ' +
    'time, before the old event is deleted', async () => {
  const {mock, event} = await dayWithMemo(
      [block(0, 30, 'Unity'), block(30, 10, 'Slack')], 'Slack', '返信済み');
  [...mock.events.values()][0].description += '設計を詰めた';
  const merged = [block(0, 45, 'Unity')];
  // One mutation of budget: the memo moves, the delete must wait.
  const first = await syncBlocksToCalendar(ENABLED_ENV, 'win-home', DATE,
      merged, {fetchFn: mock.fetchFn, budget: {remaining: 1}});
  assert.equal(first.updated.length, 1);
  assert.equal(first.remaining_deletes, 1);
  assert.ok(mock.events.has(event.id));
  const second = await syncBlocksToCalendar(ENABLED_ENV, 'win-home', DATE,
      merged, {fetchFn: mock.fetchFn});
  assert.deepEqual(second.deleted, [event.id]);
  const [only] = [...mock.events.values()];
  assert.match(only.description, /memo:\n設計を詰めた\n返信済み$/);
});

test('an event with a memo is never deleted when nothing covers its ' +
    'time; one without a memo is', async () => {
  const {mock, event} = await dayWithMemo(
      [block(0, 30, 'Slack'), block(60, 30, 'Unity')], 'Slack', '残す');
  const result = await syncBlocksToCalendar(ENABLED_ENV, 'win-home', DATE,
      [], {fetchFn: mock.fetchFn});
  assert.equal(result.deleted.length, 1);
  assert.deepEqual(result.orphan_memos, [event.id]);
  assert.deepEqual([...mock.events.keys()], [event.id]);
});

test('the event sits at the times its title states', () => {
  const start = T0 + 41_000;
  const seconds = {...block(0, 26, 'Claude Code'), start_ms: start,
    end_ms: start + 26 * MIN};
  const hhmm = (iso) => new Date(Date.parse(iso) + 9 * 3600_000)
      .toISOString().slice(11, 16);
  for (const shown of [seconds, displayTimes([seconds])[0]]) {
    const body = eventBodyForBlock('mac-home', DATE, shown);
    assert.ok(body.summary.startsWith(`${hhmm(body.start.dateTime)}–` +
        `${hhmm(body.end.dateTime)}（26分）`), body.summary);
  }
});

test('one playback is one line; a range inside a minute is one time',
    () => {
      const play = (startMin, endMin, title) => ({app: 'Edge', title,
        start_ms: T0 + startMin * MIN, end_ms: T0 + endMin * MIN});
      const {description} = eventBodyForBlock('android', DATE, {
        ...block(0, 40, 'Edge'), media_titles: ['A', 'B'], media_plays: [
          play(1, 3, 'A'), play(4, 4.5, 'A'), play(10, 10.4, 'B'),
          play(30, 32, 'A')],
      });
      const lines = description.split('\n').filter((l) => /「[AB]」/.test(l))
          .map((l) => l.replace(/\d\d:/g, ''));
      assert.deepEqual(lines,
          ['01–04 Edge「A」', '10 Edge「B」', '30–32 Edge「A」']);
    });

test('a bare label is not a purpose', () => {
  const {summary} = eventBodyForBlock('mac-home', DATE, {
    ...block(0, 6, 'Claude Code'), project: 'Airo',
    titles: ['document:', '配色を直して']});
  assert.match(summary, /Airo — 配色を直して$/);
});

test('a journey reads as 外出, 着いた and 帰宅', () => {
  const t0 = Date.parse('2026-12-17T12:10:00+09:00');
  const block = (title, place, minutes) => ({app: '移動', title, start_ms: t0,
    end_ms: t0 + minutes * 60_000, cluster: 'Other', place: {state: 'move',
      leave_ms: t0, arrive_ms: t0 + minutes * 60_000, ...place}});
  const out = eventBodyForBlock('android', '2026-12-17', block('家 → 大学',
      {from: '家', to: '大学', from_home: true, to_home: false,
        transport: '乗り物30分'}, 45));
  assert.equal(out.summary, '12:10–12:55（45分）移動 家 → 大学');
  assert.match(out.description, /12:10 外出\n12:55 大学に着いた\n乗り物30分/);
  const back = eventBodyForBlock('android', '2026-12-17', block('大学 → 家',
      {from: '大学', to: '家', from_home: false, to_home: true}, 50));
  assert.match(back.description, /12:10 大学を出た\n13:00 帰宅/);
  const still = eventBodyForBlock('android', '2026-12-17', {...block('外出中',
      {from: '家', to: null, from_home: true}, 20), place: {state: 'move',
    from: '家', to: null, from_home: true, leave_ms: t0, arrive_ms: null}});
  assert.equal(still.summary, '12:10–12:30（20分）外出中');
});

test('phone use inside a stay does not cut the stay short', () => {
  const t0 = Date.parse('2026-12-17T13:00:00+09:00');
  const h = 3600_000;
  const [stay, use] = displayTimes([
    {app: '滞在', start_ms: t0, end_ms: t0 + 5 * h, place: {state: 'stay'}},
    {app: 'Edge', start_ms: t0 + h, end_ms: t0 + 2 * h},
  ], {singleLine: true});
  assert.equal(stay.display_end_ms, t0 + 5 * h);
  assert.equal(use.display_start_ms, t0 + h);
});
