// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Tests for blocks.js (DESIGN.md section 7 + section 14
 * additions). Times are epoch ms built from a JST morning base so durations
 * read naturally. Run with `node --test`.
 */

import assert from 'node:assert/strict';
import {test} from 'node:test';

import {eventBodyForBlock} from '../calendar.js';
import {
  makeBlocks, computeCoverage, isTrivialTitle,
} from '../blocks.js';

const MIN = 60_000;
const SEC = 1000;
/** 2026-12-17T09:00:00+09:00 */
const T0 = Date.parse('2026-12-17T09:00:00+09:00');

/**
 * Builds a record starting `startMin` minutes after T0.
 * @param {number} startMin
 * @param {number} durMin
 * @param {string} app
 * @param {!Object=} extra
 * @return {!Object}
 */
function rec(startMin, durMin, app, extra = {}) {
  return {
    device: 'win-home', source: 'pc-agent', kind: 'foreground',
    start_ms: T0 + startMin * MIN,
    end_ms: T0 + (startMin + durMin) * MIN,
    app, ...extra,
  };
}

test('synthetic PC day (prototype parity): detour folds, noise drops',
    () => {
      const day = [
        rec(0, 60, 'Unity'),
        rec(60, 1, 'Chrome', {domain: 'amazon.co.jp', title: 'Amazon'}),
        rec(61, 59, 'Unity'),
        rec(120, 10, 'Slack'),
        rec(130, 0.05, 'Noise'), // 3s
        rec(150, 10, 'Docs'),
      ];
      const {blocks, coverage} = makeBlocks(day, {
        windowStartMs: T0, windowEndMs: T0 + 180 * MIN,
      });
      assert.deepEqual(blocks.map((b) => b.app),
          ['Unity', 'Slack', 'Docs']);
      assert.equal(blocks[0].detours.length, 1);
      assert.equal(blocks[0].detours[0].domain, 'amazon.co.jp');
      assert.equal(blocks[0].active_ms, 119 * MIN);
      assert.equal(blocks[0].span_ms, 120 * MIN);
      assert.ok(coverage.coverage > 0.7 && coverage.coverage < 0.85,
          `coverage ${coverage.coverage}`);
      assert.equal(coverage.unknown_gaps[0].start_ms, T0 + 130 * MIN);
      assert.equal(coverage.unknown_gaps[0].end_ms, T0 + 150 * MIN);
    });

test('heartbeat merge: same app/title within 10s extends, flood <=5s ' +
    'counts as active', () => {
      const records = [
        {start_ms: T0, end_ms: T0 + 30 * SEC, app: 'Unity',
          title: 'ExampleProject - Unity'},
        // 4s gap: heartbeat merge + flood.
        {start_ms: T0 + 34 * SEC, end_ms: T0 + 64 * SEC, app: 'Unity',
          title: 'ExampleProject - Unity'},
        // 8s gap: heartbeat merge, no flood.
        {start_ms: T0 + 72 * SEC, end_ms: T0 + 132 * SEC, app: 'Unity',
          title: 'ExampleProject - Unity'},
      ];
      const {blocks} = makeBlocks(records);
      assert.equal(blocks.length, 1);
      assert.equal(blocks[0].span_ms, 132 * SEC);
      // 30 + 4 (flood) + 30 + 60 = 124s active.
      assert.equal(blocks[0].active_ms, 124 * SEC);
    });

test('heartbeat merge does not join different titles', () => {
      const records = [
        rec(0, 10, 'Chrome', {title: 'A', domain: 'a.example'}),
        rec(10, 10, 'Chrome', {title: 'B', domain: 'b.example'}),
      ];
      const {blocks} = makeBlocks(records);
      // Different domains are different blocks (no category merge).
      assert.equal(blocks.length, 2);
      assert.deepEqual(blocks.map((b) => b.domain),
          ['a.example', 'b.example']);
    });

test('AFK trim: wholly input-inactive >=5min stretch is removed ' +
    'retroactively on PC', () => {
      const records = [
        rec(0, 30, 'Unity', {input_active: true}),
        rec(30, 20, 'Unity', {input_active: false}),
        rec(50, 10, 'Slack', {input_active: true}),
      ];
      const {blocks} = makeBlocks(records);
      const unity = blocks.find((b) => b.app === 'Unity');
      assert.equal(unity.end_ms, T0 + 30 * MIN);
      assert.equal(unity.active_ms, 30 * MIN);
    });

test('AFK trim keeps passive activity and short inactive stretches',
    () => {
      const records = [
        rec(0, 20, 'Claude Code', {input_active: false, passive: true}),
        rec(20, 3, 'Docs', {input_active: false}), // reading, < 5min
        rec(23, 10, 'Unity', {input_active: true}),
      ];
      const {blocks} = makeBlocks(records);
      assert.deepEqual(blocks.map((b) => b.app),
          ['Claude Code', 'Docs', 'Unity']);
    });

test('AFK marker >=5min cuts the overlapped span out of a block', () => {
      const records = [
        rec(0, 60, 'Unity', {input_active: true}),
        {kind: 'afk', start_ms: T0 + 20 * MIN, end_ms: T0 + 40 * MIN},
      ];
      const {blocks} = makeBlocks(records);
      // Two Unity pieces 20min apart: gap is afk but > 10min cap, so
      // they stay separate blocks.
      assert.equal(blocks.length, 2);
      assert.equal(blocks[0].end_ms, T0 + 20 * MIN);
      assert.equal(blocks[1].start_ms, T0 + 40 * MIN);
      assert.equal(blocks[1].gap_before_kind, 'afk');
    });

test('phone: screen-off gap with short use inside says both', () => {
  // 2026-12-18 17:03-19:27 shape: long lock, short uses below
  // the 3min phone threshold, then a real block. The gap must
  // not read as pure screen-off.
  const records = [
    rec(0, 10, 'Game'),
    {kind: 'lock', start_ms: T0 + 10 * MIN, end_ms: T0 + 100 * MIN},
    rec(100, 1, 'Calendar'),
    {kind: 'lock', start_ms: T0 + 101 * MIN, end_ms: T0 + 140 * MIN},
    rec(140, 10, 'Muse'),
  ];
  const {blocks} = makeBlocks(records, {deviceType: 'phone'});
  const muse = blocks.find((b) => b.app === 'Muse');
  assert.equal(muse.gap_before_kind, 'lock_short_use');
  // A sub-second blip inside the lock is not short use.
  const blip = makeBlocks([
    rec(0, 10, 'Game'),
    {kind: 'lock', start_ms: T0 + 10 * MIN, end_ms: T0 + 100 * MIN},
    {start_ms: T0 + 50 * MIN, end_ms: T0 + 50 * MIN + 500,
      app: 'Silent Snap', kind: 'foreground'},
    rec(100, 10, 'Muse'),
  ], {deviceType: 'phone'});
  assert.equal(
      blip.blocks.find((b) => b.app === 'Muse').gap_before_kind,
      'lock');
});

test('phone: no AFK trim (sessions end at screen-off)', () => {
      const records = [
        rec(0, 20, 'YouTube', {input_active: false, source: 'screentime'}),
      ];
      const {blocks} = makeBlocks(records, {deviceType: 'phone'});
      assert.equal(blocks.length, 1);
      assert.equal(blocks[0].active_ms, 20 * MIN);
    });

test('noise: <=5s dropped after heartbeat merge', () => {
      const records = [
        rec(0, 30, 'Unity'),
        {start_ms: T0 + 30 * MIN, end_ms: T0 + 30 * MIN + 5 * SEC,
          app: 'Toast'},
        rec(31, 10, 'Slack'),
      ];
      const {blocks} = makeBlocks(records);
      assert.deepEqual(blocks.map((b) => b.app), ['Unity', 'Slack']);
      assert.equal(blocks[0].detours.length, 0);
    });

test('same-app merge across idle gap <=10min; span includes gap, ' +
    'active does not', () => {
      const records = [
        rec(0, 30, 'Unity'),
        {kind: 'idle', start_ms: T0 + 30 * MIN, end_ms: T0 + 38 * MIN},
        rec(38, 20, 'Unity'),
      ];
      const {blocks} = makeBlocks(records);
      assert.equal(blocks.length, 1);
      assert.equal(blocks[0].span_ms, 58 * MIN);
      assert.equal(blocks[0].active_ms, 50 * MIN);
    });

test('same-app merge across unknown short gap <=10min', () => {
      const {blocks} = makeBlocks([rec(0, 30, 'Unity'), rec(37, 20, 'Unity')]);
      assert.equal(blocks.length, 1);
      assert.equal(blocks[0].active_ms, 50 * MIN);
    });

test('REGRESSION section 14: no merge/fold across a sleep gap ' +
    '(01:39-06:53 prototype bug)', () => {
      const night = Date.parse('2026-12-17T01:00:00+09:00');
      const at = (h, m) => Date.parse(
          `2026-12-17T${String(h).padStart(2, '0')}:` +
          `${String(m).padStart(2, '0')}:00+09:00`);
      const records = [
        {start_ms: at(1, 0), end_ms: at(1, 39), app: 'Unity'},
        {kind: 'sleep', start_ms: at(1, 39), end_ms: at(6, 53)},
        // Short block right after waking: must NOT fold into the
        // pre-sleep Unity block and stretch it across the night.
        {start_ms: at(6, 53), end_ms: at(6, 54), app: 'Chrome',
          domain: 'amazon.co.jp'},
        {start_ms: at(6, 54), end_ms: at(7, 30), app: 'Unity'},
      ];
      assert.ok(night < at(1, 39));
      const {blocks} = makeBlocks(records);
      const first = blocks[0];
      assert.equal(first.app, 'Unity');
      assert.equal(first.end_ms, at(1, 39),
          'pre-sleep block must end at sleep start');
      assert.equal(first.detours.length, 0);
      // Morning Unity is its own block; the short Chrome folds into
      // the morning block (neighbour within cap), not across sleep.
      const morning = blocks[blocks.length - 1];
      assert.equal(morning.app, 'Unity');
      assert.ok(morning.start_ms >= at(6, 53));
      assert.equal(blocks.length, 2);
      assert.equal(morning.gap_before_kind, 'sleep');
      assert.equal(morning.is_sphere_start, true);
    });

test('REGRESSION: short block after a long unknown gap stands alone',
    () => {
      const records = [
        rec(0, 60, 'Unity'),
        rec(300, 1, 'Chrome', {domain: 'amazon.co.jp'}), // 4h later
        rec(400, 30, 'Slack'),
      ];
      const {blocks} = makeBlocks(records);
      assert.deepEqual(blocks.map((b) => b.app),
          ['Unity', 'Chrome', 'Slack']);
      assert.equal(blocks[0].end_ms, T0 + 60 * MIN);
      assert.equal(blocks[0].detours.length, 0);
    });

test('detour >=2min is an independent block; <2min folds', () => {
      const folded = makeBlocks([
        rec(0, 30, 'Unity'),
        rec(30, 1.5, 'Chrome', {domain: 'amazon.co.jp'}),
        rec(31.5, 30, 'Unity'),
      ]).blocks;
      assert.equal(folded.length, 1);
      assert.equal(folded[0].detours.length, 1);

      const independent = makeBlocks([
        rec(0, 30, 'Unity'),
        rec(30, 2, 'Chrome', {domain: 'amazon.co.jp'}),
        rec(32, 30, 'Unity'),
      ]).blocks;
      assert.deepEqual(independent.map((b) => b.app),
          ['Unity', 'Chrome', 'Unity']);
    });

test('session boundary >15min, sphere boundary >30min', () => {
      const {blocks} = makeBlocks([
        rec(0, 30, 'Unity'),
        rec(50, 30, 'Slack'),   // 20min gap: session, not sphere
        rec(120, 30, 'Docs'),   // 40min gap: sphere
      ]);
      assert.equal(blocks[1].is_session_start, true);
      assert.equal(blocks[1].is_sphere_start, false);
      assert.equal(blocks[1].session_index, 1);
      assert.equal(blocks[2].is_sphere_start, true);
      assert.equal(blocks[2].sphere_index, 1);
    });

test('detour candidate: A-B-A return, labelled candidate only', () => {
      const records = [
        rec(0, 40, 'Unity', {project: 'example-project'}),
        rec(40, 5, 'Chrome', {domain: 'amazon.co.jp', title: 'Amazon'}),
        rec(45, 40, 'Unity', {project: 'example-project'}),
      ];
      const {blocks} = makeBlocks(records);
      assert.equal(blocks[1].app, 'Chrome');
      assert.equal(blocks[1].detour_candidate, true);
    });

test('no detour candidate without A-B-A return', () => {
      const {blocks} = makeBlocks([
        rec(0, 40, 'Unity', {project: 'example-project'}),
        rec(40, 5, 'Chrome', {domain: 'amazon.co.jp'}),
        rec(45, 40, 'Slack'),
      ]);
      assert.equal(blocks[1].detour_candidate, false);
    });

test('coverage: known sleep/afk leave the denominator; unknown gap ' +
    'is reported separately', () => {
      const records = [
        rec(0, 60, 'Unity'),
        {kind: 'sleep', start_ms: T0 + 60 * MIN, end_ms: T0 + 120 * MIN},
        rec(150, 30, 'Slack'),
      ];
      const {blocks} = makeBlocks(records);
      const coverage = computeCoverage(
          blocks, records, T0, T0 + 180 * MIN);
      assert.equal(coverage.recorded_span_ms, 90 * MIN);
      assert.equal(coverage.known_gap_ms, 60 * MIN);
      assert.equal(coverage.awake_estimate_ms, 120 * MIN);
      assert.equal(coverage.coverage, 0.75);
      assert.equal(coverage.unknown_gap_ms, 30 * MIN);
    });

test('span vs active kept separate across merged idle (section 14)',
    () => {
      // Phone-like pattern from the prototype validation: span 7.0h
      // vs active 4.6h must not collapse into one number.
      const records = [];
      let t = 0;
      for (let i = 0; i < 10; i++) {
        records.push(rec(t, 27.6, 'X')); // 4.6h active total
        t += 27.6 + 9;                  // idle gaps push span out
      }
      const {blocks} = makeBlocks(records, {deviceType: 'phone'});
      const span = blocks.reduce((s, b) => s + b.span_ms, 0);
      const active = blocks.reduce((s, b) => s + b.active_ms, 0);
      assert.ok(Math.abs(active - 276 * MIN) < MIN);
      assert.ok(span > active);
      for (const b of blocks) {
        assert.ok(b.span_ms >= b.active_ms);
      }
    });

test('empty and marker-only input produce no blocks', () => {
      assert.deepEqual(makeBlocks([]).blocks, []);
      const {blocks, coverage} = makeBlocks([
        {kind: 'sleep', start_ms: T0, end_ms: T0 + 60 * MIN},
      ], {windowStartMs: T0, windowEndMs: T0 + 60 * MIN});
      assert.deepEqual(blocks, []);
      assert.equal(coverage.unknown_gap_ms, 0);
    });

test('provisional record ending at day end is capped at run time', () => {
  // Regression 2026-12-18: ongoing phone session closed at midnight
  // filled the future in the calendar (17:03-24:00).
  const nowMs = T0 + 30 * MIN;
  const {blocks} = makeBlocks(
      [rec(0, 15 * 60, 'ScreenTime Bridge',
          {input_active: true, meta: {interactions: 3}})],
      {deviceType: 'phone', nowMs,
        windowStartMs: T0, windowEndMs: T0 + 15 * 60 * MIN});
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].end_ms, nowMs);
  assert.ok(blocks.every((b) => b.end_ms <= nowMs));
});

test('record starting in the future produces no block', () => {
  const nowMs = T0 + 30 * MIN;
  const {blocks} = makeBlocks([rec(60, 30, 'Unity')], {nowMs});
  assert.deepEqual(blocks, []);
});

test('launcher is base layer: no block, gap is home not unknown', () => {
  // 2026-12-18 shape: Smart Launcher between apps.
  const day = [
    rec(0, 30, 'Discord', {meta: {package: 'com.discord'}}),
    rec(30, 20, 'Smart Launcher',
        {title: 'ginlemon.flowerfree',
          meta: {package: 'ginlemon.flowerfree'}}),
    rec(50, 30, 'Mercari', {meta: {package: 'com.kouzoh.mercari'}}),
  ];
  const {blocks, coverage} = makeBlocks(day, {
    deviceType: 'phone', windowStartMs: T0, windowEndMs: T0 + 80 * MIN});
  assert.deepEqual(blocks.map((b) => b.app), ['Discord', 'Mercari']);
  assert.equal(blocks[1].gap_before_kind, 'home');
  assert.equal(coverage.unknown_gap_ms, 0);
  assert.ok(coverage.known_gaps.some((g) => g.kind === 'home'));
});

test('long launcher stretch breaks same-app merge', () => {
  const day = [
    rec(0, 30, 'Discord'),
    rec(30, 60, 'Smart Launcher', {meta: {package: 'ginlemon.flowerfree'}}),
    rec(90, 30, 'Discord'),
  ];
  const {blocks} = makeBlocks(day, {deviceType: 'phone'});
  assert.equal(blocks.length, 2);
  assert.ok(blocks.every((b) => b.app === 'Discord'));
});

test('brief home return still merges same app within cap', () => {
  const day = [
    rec(0, 30, 'Discord'),
    rec(30, 2, 'Smart Launcher', {meta: {package: 'ginlemon.flowerfree'}}),
    rec(32, 30, 'Discord'),
  ];
  const {blocks} = makeBlocks(day, {deviceType: 'phone'});
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].active_ms, 60 * MIN);
});

test('launcher list is configurable', () => {
  const day = [rec(0, 30, 'MyHome', {meta: {package: 'com.example.home'}})];
  assert.equal(makeBlocks(day, {deviceType: 'phone'}).blocks.length, 1);
  assert.deepEqual(makeBlocks(day, {
    deviceType: 'phone', launcherPackages: ['com.example.home'],
  }).blocks, []);
});

test('media-session title rides the foreground block of the same app', () => {
  const day = [
    rec(0, 30, 'Edge', {title: 'com.microsoft.emmx',
      meta: {package: 'com.microsoft.emmx'}}),
    rec(2, 20, 'Edge', {title: 'Some Video', passive: true,
      input_active: false,
      meta: {package: 'com.microsoft.emmx', source: 'media-session'}}),
  ];
  const {blocks} = makeBlocks(day, {deviceType: 'phone'});
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].app, 'Edge');
  assert.deepEqual(blocks[0].media_titles, ['Some Video']);
});

test('regression: phantom foreground session does not stretch ' +
    '(2026-12-18 ScreenTime Bridge 17:03-19:23)', () => {
  // Shape of the real bug: ongoing session closed at day end by the
  // collector, received by the server at its start; other apps'
  // records follow hours later. The block must not cover them.
  const day = [
    rec(0, 417, 'ScreenTime Bridge', {
      device: 'android', source: 'screentime-bridge',
      received_at_ms: T0,
    }),
    rec(93, 1, 'Calendar', {device: 'android',
      source: 'screentime-bridge', received_at_ms: T0 + 200 * MIN}),
    rec(120, 30, 'Edge', {device: 'android',
      source: 'screentime-bridge', received_at_ms: T0 + 200 * MIN}),
  ];
  const {blocks} = makeBlocks(day, {
    deviceType: 'phone', nowMs: T0 + 200 * MIN,
    windowStartMs: T0, windowEndMs: T0 + 200 * MIN,
  });
  assert.ok(!blocks.some((b) => b.app === 'ScreenTime Bridge' &&
      b.end_ms > T0 + 5 * MIN),
  JSON.stringify(blocks.map((b) => [b.app, b.start_ms, b.end_ms])));
  const edge = blocks.find((b) => b.app === 'Edge');
  assert.equal(edge.end_ms, T0 + 150 * MIN);
});

test('same-source foreground arbitration caps overlap at next start',
    () => {
      const day = [
        rec(0, 120, 'Unity'),
        rec(30, 30, 'Slack'),
      ];
      const {blocks} = makeBlocks(day, {
        windowStartMs: T0, windowEndMs: T0 + 180 * MIN,
      });
      const unity = blocks.find((b) => b.app === 'Unity');
      assert.equal(unity.end_ms, T0 + 30 * MIN);
    });

test('log-harvest Claude Code session keeps its title (not AFK-trimmed)',
    () => {
      // Shape sent by harvest_claude_logs.py: session interval with
      // passive=false, input_active=false, plus zero-length titled
      // prompt points. Regression 2026-12-18: AFK trim dropped the
      // session and noise drop ate the prompt points, leaving plain
      // "Claude Code" calendar blocks.
      const records = [
        rec(0, 0, 'Claude Code', {
          source: 'log-harvest', kind: 'prompt', input_active: true,
          title: 'fix the thing',
        }),
        rec(0, 33, 'Claude Code', {
          source: 'log-harvest', kind: 'session',
          input_active: false, passive: false, title: 'fix the thing',
        }),
        rec(5, 0, 'Claude Code', {
          source: 'log-harvest', kind: 'prompt', input_active: true,
          title: 'second prompt',
        }),
      ];
      const {blocks} = makeBlocks(records);
      assert.equal(blocks.length, 1);
      assert.equal(blocks[0].app, 'Claude Code');
      assert.ok(blocks[0].titles.includes('fix the thing'));
      assert.ok(blocks[0].titles.includes('second prompt'));
    });

test('per-app blocks: no category merge across apps', () => {
  const base = Date.parse('2026-12-18T10:00:00+09:00');
  const rec = (app, startMin, endMin) => ({
    device: 'android', source: 'screentime-bridge', kind: 'foreground',
    start_ms: base + startMin * 60000, end_ms: base + endMin * 60000,
    app, title: null, domain: null, project: null,
    input_active: true, passive: false, meta: {},
  });
  const {blocks} = makeBlocks([
    rec('Chrome', 0, 10), rec('Google', 12, 20), rec('Chrome', 25, 40),
    rec('Slack', 45, 50), rec('Gmail', 52, 55), rec('Slack', 56, 65),
  ], {deviceType: 'phone'});
  assert.deepEqual(blocks.map((b) => b.app),
      ['Chrome', 'Google', 'Chrome', 'Slack', 'Gmail', 'Slack']);
});

test('Edge >=5min foreground stays independent', () => {
  const base = Date.parse('2026-12-18T10:00:00+09:00');
  const rec = (app, startMin, endMin, extra = {}) => ({
    device: 'android', source: 'screentime-bridge', kind: 'foreground',
    start_ms: base + startMin * 60000, end_ms: base + endMin * 60000,
    app, title: null, domain: null, project: null,
    input_active: true, passive: false, meta: {}, ...extra,
  });
  // Neighbours on both sides must not absorb Edge,
  // and a short detour must not fold into it or extend its span.
  const {blocks} = makeBlocks([
    rec('Google', 0, 10), rec('Edge', 12, 22), rec('Slack', 22, 23),
    rec('Google', 25, 35),
  ], {deviceType: 'phone'});
  const edge = blocks.filter((b) => b.app === 'Edge');
  assert.equal(edge.length, 1);
  assert.equal(edge[0].start_ms, base + 12 * 60000);
  assert.equal(edge[0].end_ms, base + 22 * 60000);
  assert.equal(edge[0].detours.length, 0);
  // Short Edge (<5min) still folds/merges as before.
  const short = makeBlocks([
    rec('Google', 0, 10), rec('Edge', 12, 15), rec('Google', 17, 27),
  ], {deviceType: 'phone'}).blocks;
  assert.deepEqual(short.map((b) => b.app),
      ['Google', 'Edge', 'Google']);
});

test('adjacent apps stay separate blocks', () => {
  const base = Date.parse('2026-12-18T12:00:00+09:00');
  const rec = (app, startMin, endMin) => ({
    device: 'android', source: 'screentime-bridge', kind: 'foreground',
    start_ms: base + startMin * 60000, end_ms: base + endMin * 60000,
    app, title: null, domain: null, project: null,
    input_active: true, passive: false, meta: {},
  });
  const {blocks} = makeBlocks([
    rec('Slack', 0, 8), rec('Docs', 8, 12), rec('Slack', 14, 23),
    rec('Bumble', 23, 26), rec('Slack', 26, 35),
    rec('平戸バス', 40, 43),
  ], {deviceType: 'phone'});
  assert.deepEqual(blocks.map((b) => b.app),
      ['Slack', 'Docs', 'Slack', 'Bumble', 'Slack', '平戸バス']);
});

test('phone: <10s foreground and system intrusions form no block', () => {
  const base = Date.parse('2026-12-18T12:00:00+09:00');
  const rec = (app, startS, endS, extra = {}) => ({
    device: 'android', source: 'screentime-bridge', kind: 'foreground',
    start_ms: base + startS * 1000, end_ms: base + endS * 1000,
    app, title: extra.title || null, domain: null, project: null,
    input_active: true, passive: false, meta: extra.meta || {},
  });
  const {blocks} = makeBlocks([
    rec('Edge', 0, 600),
    rec('System UI', 600, 660, {meta: {package: 'com.android.systemui'}}),
    rec('Gmail', 660, 665),
    rec('Muse', 665, 900),
  ], {deviceType: 'phone'});
  assert.deepEqual(blocks.map((b) => b.app), ['Edge', 'Muse']);
});

test('overlapping apps: dominant wins, weaker in detours', () => {
  const base = Date.parse('2026-12-18T12:00:00+09:00');
  const rec = (app, startMin, endMin, extra = {}) => ({
    device: 'mac-home', source: extra.source || 'pc-agent',
    kind: 'foreground',
    start_ms: base + startMin * 60000, end_ms: base + endMin * 60000,
    app, title: extra.title || null, domain: null, project: null,
    input_active: true, passive: Boolean(extra.passive), meta: {},
  });
  // Long passive Claude session behind shorter foreground Chrome:
  // Claude has far more active time, so Claude is the block and
  // Chrome the note. Protected Edge (>=5min) is never absorbed.
  const {blocks} = makeBlocks([
    rec('Claude Code', 0, 60, {passive: true, title: 'fix blocks',
        source: 'claude-hook'}),
    rec('Chrome', 10, 20),
  ]);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].app, 'Claude Code');
  assert.equal(blocks[0].detours[0].app, 'Chrome');
  const protectedEdge = makeBlocks([
    rec('Claude Code', 0, 60, {passive: true, title: 'fix blocks',
        source: 'claude-hook'}),
    rec('Edge', 10, 20),
  ]).blocks;
  assert.deepEqual(protectedEdge.map((b) => b.app),
      ['Claude Code', 'Edge']);
  // Foreground dominant, weak Claude prompt survives as detour
  // title for calendar importance ranking.
  const weak = makeBlocks([
    rec('Edge', 0, 60),
    rec('Claude Code', 10, 15, {passive: true, title: 'ship it',
        source: 'claude-hook'}),
  ]).blocks;
  assert.equal(weak.length, 1);
  assert.equal(weak[0].app, 'Edge');
  assert.equal(weak[0].detours[0].title, 'ship it');
});

test('trivial Claude titles never reach block titles (POOGI)', () => {
  const base = Date.parse('2026-12-18T12:00:00+09:00');
  const rec = (title, startMin, endMin) => ({
    device: 'mac-home', source: 'log-harvest', kind: 'session',
    start_ms: base + startMin * 60000, end_ms: base + endMin * 60000,
    app: 'Claude Code', title, domain: null, project: null,
    input_active: false, passive: true, meta: {},
  });
  const {blocks} = makeBlocks([
    rec('/exit', 0, 30), rec('!build.sh', 30, 60),
    rec('implement quality loop', 60, 90),
  ]);
  const titles = blocks.flatMap((b) => b.titles || []);
  assert.ok(!titles.includes('/exit'));
  assert.ok(!titles.includes('!build.sh'));
  assert.ok(titles.includes('implement quality loop'));
});

test('injected Claude titles are trivial; real prompts are kept', () => {
  for (const title of [
    '[Subagent hand-back] the subagent finished',
    '[Request interrupted by user]',
    '[Image #1]',
    'Your claude.ai usage limit has reset. You can now continue.',
    'continue', 'Continue.',
  ]) {
    assert.equal(isTrivialTitle(title), true, title);
  }
  for (const title of [
    '[bug] ログインを直して',
    'usage limit の表示を直して',
    'ブロック表示を直して',
  ]) {
    assert.equal(isTrivialTitle(title), false, title);
  }
  // Stored injected titles/context prompts never reach a block.
  const base = Date.parse('2026-12-20T12:00:00+09:00');
  const {blocks} = makeBlocks([{
    device: 'mac-home', source: 'claude-hook', kind: 'session',
    start_ms: base, end_ms: base + 30 * MIN, app: 'Claude Code',
    title: '[Subagent hand-back] done', project: 'proj',
    input_active: false, passive: true,
    meta: {context: {
      cwd: '/Users/u/proj',
      prompts: ['[Subagent hand-back] done',
        'Your claude.ai usage limit has reset', '本当の依頼'],
      files: [],
    }},
  }]);
  assert.equal(blocks.length, 1);
  assert.deepEqual(blocks[0].titles, []);
  assert.deepEqual(blocks[0].context.prompts, ['本当の依頼']);
});

test('Claude point records annotate intervals, never stand alone',
    () => {
      const base = Date.parse('2026-12-22T12:00:00+09:00');
      const point = (startMin, extra = {}) => ({
        device: 'mac-home', source: 'claude-hook', kind: 'prompt',
        start_ms: base + startMin * MIN,
        end_ms: base + startMin * MIN, app: 'Claude Code',
        project: 'proj', input_active: true, passive: false,
        meta: {}, ...extra,
      });
      // Lone prompt + session points: no 0-minute blocks.
      assert.deepEqual(makeBlocks([
        point(0, {title: 'lonely prompt'}),
        point(5, {kind: 'session', input_active: false}),
        point(10, {kind: 'session', input_active: false}),
      ]).blocks, []);
      // Prompt point annotates its Stop interval (title/context),
      // session points inside it add nothing and extend nothing.
      const {blocks} = makeBlocks([
        point(0, {
          title: 'fix the thing',
          meta: {context: {cwd: '/Users/u/proj',
            prompts: ['fix the thing'], files: []}},
        }),
        {
          device: 'mac-home', source: 'claude-hook', kind: 'session',
          start_ms: base, end_ms: base + 7 * MIN, app: 'Claude Code',
          title: null, project: 'proj',
          input_active: false, passive: true, meta: {},
        },
        point(7, {kind: 'session', input_active: false}),
      ]);
      assert.equal(blocks.length, 1);
      assert.equal(blocks[0].span_ms, 7 * MIN);
      assert.ok(blocks[0].titles.includes('fix the thing'));
      assert.equal(blocks[0].context.cwd, '/Users/u/proj');
    });

test('short real Claude interval still blocks; titled blip does not',
    () => {
      const base = Date.parse('2026-12-22T15:00:00+09:00');
      const session = (startMs, durMs, title) => ({
        device: 'mac-home', source: 'claude-hook', kind: 'session',
        start_ms: startMs, end_ms: startMs + durMs,
        app: 'Claude Code', title, project: 'proj',
        input_active: false, passive: true, meta: {},
      });
      // 30s of real Claude work (isolated) is its own block.
      const short = makeBlocks([session(base, 30 * SEC, 'quick fix')]);
      assert.equal(short.blocks.length, 1);
      assert.equal(short.blocks[0].span_ms, 30 * SEC);
      // A <30s titled span is a fragment, title notwithstanding.
      assert.deepEqual(
          makeBlocks([session(base, 3 * SEC, 'quick fix')]).blocks,
          []);
      assert.deepEqual(
          makeBlocks([session(base, 20 * SEC, 'quick fix')]).blocks,
          []);
    });

test('short search series merges into one joined-title block', () => {
  const base = Date.parse('2026-12-18T12:00:00+09:00');
  const rec = (app, startMin, endMin) => ({
    device: 'android', source: 'screentime-bridge', kind: 'foreground',
    start_ms: base + startMin * 60000, end_ms: base + endMin * 60000,
    app, title: null, domain: null, project: null,
    input_active: true, passive: false, meta: {},
  });
  // Google 2min -> Edge 2.5min -> Google 1.5min: one row.
  const {blocks} = makeBlocks([
    rec('Slack', 0, 10),
    rec('Google', 10, 12), rec('Edge', 12, 14.5), rec('Google', 14.5, 16),
    rec('Slack', 16, 30),
  ], {deviceType: 'phone'});
  assert.deepEqual(blocks.map((b) => b.app),
      ['Slack', 'Google, Edge', 'Slack']);
  assert.equal(blocks[1].active_ms, 6 * 60000);
  assert.deepEqual(blocks[1].apps, ['Google', 'Edge']);
  assert.deepEqual(blocks[1].detours.map((d) => d.app),
      ['Google', 'Edge', 'Google']);
  // A long stretch breaks the series; intentional Edge stays alone.
  const long = makeBlocks([
    rec('Google', 0, 3), rec('Edge', 3, 13), rec('Google', 13, 16),
  ], {deviceType: 'phone'}).blocks;
  assert.deepEqual(long.map((b) => b.app), ['Google', 'Edge', 'Google']);
  // Non-search app between short searches breaks the series.
  const broken = makeBlocks([
    rec('Google', 0, 3), rec('Slack', 3, 13), rec('Edge', 13, 16),
  ], {deviceType: 'phone'}).blocks;
  assert.deepEqual(broken.map((b) => b.app), ['Google', 'Slack', 'Edge']);
  // A lone short search stretch keeps ordinary detour behaviour.
  const lone = makeBlocks([
    rec('Slack', 0, 10), rec('Google', 10, 11), rec('Slack', 11, 30),
  ], {deviceType: 'phone'}).blocks;
  assert.deepEqual(lone.map((b) => b.app), ['Slack']);
});

test('short work/personal communication series merge, never cross', () => {
  const base = Date.parse('2026-12-18T12:00:00+09:00');
  const rec = (app, startMin, endMin) => ({
    device: 'android', source: 'screentime-bridge', kind: 'foreground',
    start_ms: base + startMin * 60000, end_ms: base + endMin * 60000,
    app, title: null, domain: null, project: null,
    input_active: true, passive: false, meta: {},
  });
  const {blocks} = makeBlocks([
    rec('Unity', 0, 10),
    // Work series: Slack -> Gmail -> Docs, each <3min.
    rec('Slack', 10, 12), rec('Gmail', 12, 13.5), rec('Docs', 13.5, 15),
    // Personal series right after: must not merge with work.
    rec('LINE', 15, 17), rec('Bumble', 17, 19.5),
    rec('Unity', 19.5, 40),
  ], {deviceType: 'phone'});
  assert.deepEqual(blocks.map((b) => b.app),
      ['Unity', 'Slack, Gmail, Docs', 'LINE, Bumble', 'Unity']);
  assert.equal(blocks[1].active_ms, 5 * 60000);
  assert.equal(blocks[2].active_ms, 4.5 * 60000);
});

test('brief Edge hop bridges a work series, personal does not', () => {
  const base = Date.parse('2026-12-18T12:00:00+09:00');
  const rec = (app, startMin, endMin) => ({
    device: 'android', source: 'screentime-bridge', kind: 'foreground',
    start_ms: base + startMin * 60000, end_ms: base + endMin * 60000,
    app, title: null, domain: null, project: null,
    input_active: true, passive: false, meta: {},
  });
  const {blocks} = makeBlocks([
    rec('Slack', 0, 2), rec('Edge', 2, 2.2), rec('Gmail', 2.2, 4.5),
    rec('LINE', 4.5, 7.5), rec('Slack', 7.5, 9.5), rec('Gmail', 9.5, 11.5),
  ], {deviceType: 'phone'});
  assert.deepEqual(blocks.map((b) => b.app),
      ['Slack, Gmail', 'LINE', 'Slack, Gmail']);
});

import {linkRelatedBlocks} from '../blocks.js';
test('Muse phone block links to adjacent Claude Code Mac block', () => {
  const byDevice = {
    android: [{app: 'Muse', start_ms: 0, end_ms: 600_000, titles: []}],
    'mac-home': [{app: 'Claude Code', start_ms: 900_000,
      end_ms: 1_800_000, titles: ['表示を直して'], project: 'activity-logging'}],
    'win-home': [{app: 'Edge', start_ms: 0, end_ms: 600_000, titles: []}],
  };
  linkRelatedBlocks(byDevice);
  assert.equal(byDevice.android[0].related[0].app, 'Claude Code');
  assert.equal(byDevice['mac-home'][0].related[0].app, 'Muse');
  assert.equal(byDevice['win-home'][0].related, undefined);
});

import {sessionizeEvents} from '../blocks.js';

/** Builds a raw event record `min` after T0. */
function ev(min, type, app = null, pkg = null) {
  return {device: 'android', source: 'screentime-bridge', kind: 'event',
    start_ms: T0 + min * MIN, end_ms: T0 + min * MIN, app,
    title: pkg, meta: {event_type: type, package: pkg}};
}

test('raw events sessionize server-side (single-current, cuts, gaps)',
    () => {
      const events = [
        ev(0, 'screen_interactive'), ev(0, 'keyguard_hidden'),
        ev(0, 'activity_resumed', 'Edge', 'com.microsoft.emmx'),
        ev(5, 'user_interaction', 'Edge', 'com.microsoft.emmx'),
        ev(10, 'activity_resumed', 'Slack', 'com.Slack'),
        ev(20, 'screen_non_interactive'),
        ev(50, 'screen_interactive'),
        ev(50, 'activity_resumed', 'Edge', 'com.microsoft.emmx'),
        ev(60, 'activity_paused', 'Edge', 'com.microsoft.emmx'),
      ];
      const intervals = sessionizeEvents(
          events.map((r) => ({...r, domain: null, project: null,
            input_active: null, passive: false, received_at_ms: null})),
          T0 + 90 * MIN);
      const fg = intervals.filter((r) => r.kind === 'foreground');
      assert.deepEqual(fg.map((r) => [r.app,
        (r.end_ms - r.start_ms) / MIN, r.input_active]),
      [['Edge', 10, true], ['Slack', 10, false], ['Edge', 10, false]]);
      const off = intervals.find((r) => r.kind === 'screen_off');
      assert.equal((off.end_ms - off.start_ms) / MIN, 30);
    });

test('transient launcher over unpaused app does not lose session ' +
    '(2026-12-19 00:45 regression)', () => {
  // Game resumed, Pixel Launcher resumed for 1s and paused, game
  // itself never paused until much later: the game is foreground
  // again after the transient, with no new resumed event.
  const events = [
    ev(0, 'activity_resumed', 'Game', 'com.example.game'),
    ev(30, 'activity_resumed', 'Pixel Launcher',
        'com.google.android.apps.nexuslauncher'),
    ev(30, 'activity_paused', 'Pixel Launcher',
        'com.google.android.apps.nexuslauncher'),
    ev(80, 'activity_paused', 'Game', 'com.example.game'),
  ];
  const intervals = sessionizeEvents(
      events.map((r) => ({...r, domain: null, project: null,
        input_active: null, passive: false, received_at_ms: null})),
      T0 + 90 * MIN);
  const game = intervals.filter((r) => r.app === 'Game');
  assert.deepEqual(game.map((r) => [
    (r.start_ms - T0) / MIN, (r.end_ms - T0) / MIN]),
  [[0, 80]]);
});

test('event records supersede legacy intervals of same source; ' +
    'media detail kept; other sources unchanged', () => {
  const legacy = {device: 'android', source: 'screentime-bridge',
    kind: 'foreground', start_ms: T0, end_ms: T0 + 60 * MIN,
    app: 'Edge', title: 'com.microsoft.emmx', meta: {}};
  const media = {device: 'android', source: 'screentime-bridge',
    kind: 'foreground', start_ms: T0 + 2 * MIN, end_ms: T0 + 8 * MIN,
    app: 'Edge', title: 'Some Video', passive: true,
    meta: {source: 'media-session', package: 'com.microsoft.emmx'}};
  const pc = rec(20, 30, 'Unity');
  const events = [
    ev(0, 'activity_resumed', 'Edge', 'com.microsoft.emmx'),
    ev(10, 'activity_paused', 'Edge', 'com.microsoft.emmx'),
  ];
  const {blocks} = makeBlocks([legacy, media, pc, ...events], {
    windowStartMs: T0, windowEndMs: T0 + 90 * MIN, deviceType: 'phone',
  });
  const edge = blocks.filter((b) => b.app === 'Edge');
  assert.equal(edge.length, 1);
  assert.equal(edge[0].active_ms, 10 * MIN); // not legacy 60min
  assert.ok(blocks.some((b) => b.app === 'Unity'));
});

test('D1-shaped records: meta JSON string is parsed', () => {
  const events = [
    {...ev(0, 'activity_resumed', 'Edge', 'com.microsoft.emmx'),
      meta: JSON.stringify({event_type: 'activity_resumed',
        package: 'com.microsoft.emmx'})},
    {...ev(10, 'activity_paused', 'Edge', 'com.microsoft.emmx'),
      meta: JSON.stringify({event_type: 'activity_paused',
        package: 'com.microsoft.emmx'})},
  ];
  const {blocks} = makeBlocks(events, {
    windowStartMs: T0, windowEndMs: T0 + 90 * MIN, deviceType: 'phone',
  });
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].active_ms, 10 * MIN);
});

test('timeline interleaves main stretches and folded detours', () => {
  const {blocks} = makeBlocks([
    rec(0, 10, 'Muse'),
    rec(10, 1, 'Amazon Alexa'),
    rec(11, 19, 'Muse'),
  ], {windowStartMs: T0, windowEndMs: T0 + 30 * MIN});
  assert.equal(blocks.length, 1);
  assert.deepEqual(
      blocks[0].timeline.map((e) => [e.app, e.start_ms - T0]),
      [['Muse', 0], ['Amazon Alexa', 10 * MIN], ['Muse', 11 * MIN]]);
});

test('rapid Slack/LINE swap: separate blocks, no overlap', () => {
  const {blocks} = makeBlocks([
    rec(0, 4, 'Slack'),
    rec(4, 3, 'LINE'),
    rec(7, 4, 'Slack'),
    rec(11, 3, 'LINE'),
    rec(14, 5, 'Slack'),
  ], {windowStartMs: T0, windowEndMs: T0 + 30 * MIN});
  assert.deepEqual(blocks.map((b) => b.app),
      ['Slack', 'LINE', 'Slack', 'LINE', 'Slack']);
  for (let i = 1; i < blocks.length; i++) {
    assert.ok(blocks[i].start_ms >= blocks[i - 1].end_ms,
        'foreground blocks must not overlap');
  }
});

test('foreground-service background never absorbs foreground', () => {
  const {blocks} = makeBlocks([
    {start_ms: T0, end_ms: T0 + 600 * MIN, app: 'BuzzKill',
      kind: 'background', passive: true,
      meta: {source: 'foreground-service', package: 'com.buzzkill'}},
    rec(10, 5, 'Slack'),
    rec(20, 5, 'LINE'),
  ], {windowStartMs: T0, windowEndMs: T0 + 600 * MIN});
  assert.deepEqual(blocks.map((b) => b.app), ['Slack', 'LINE']);
});

test('8h background media without corroboration is capped', () => {
  const {blocks} = makeBlocks([
    {start_ms: T0, end_ms: T0 + 8 * 60 * MIN, app: 'Edge',
      title: 'long video', kind: 'foreground', passive: true,
      meta: {source: 'media-session', package: 'com.microsoft.emmx'}},
  ], {windowStartMs: T0, windowEndMs: T0 + 8 * 60 * MIN});
  assert.equal(blocks.length, 1);
  assert.ok(blocks[0].span_ms <= 2 * 60 * MIN,
      `span ${blocks[0].span_ms}`);
  assert.deepEqual(blocks[0].media_titles, ['long video']);
});

test('muse-annotation attaches to overlapping Muse block, no own block', () => {
  const {blocks} = makeBlocks([
    rec(0, 30, 'Muse'),
    {start_ms: T0 + 5 * MIN, end_ms: T0 + 20 * MIN, app: 'Muse',
      title: '活動記録の表示を相談', kind: 'annotation', passive: true,
      source: 'muse-annotation'},
    rec(60, 10, 'Slack'),
    {start_ms: T0 + 60 * MIN, end_ms: T0 + 70 * MIN, app: 'Muse',
      title: '重ならない注釈', kind: 'annotation', passive: true,
      source: 'muse-annotation'},
  ], {windowStartMs: T0, windowEndMs: T0 + 120 * MIN});
  assert.deepEqual(blocks.map((b) => b.app), ['Muse', 'Slack']);
  assert.deepEqual(blocks[0].annotations.map((a) => a.title),
      ['活動記録の表示を相談']);
  assert.equal(blocks[1].annotations, undefined);
});

test('phone single line: overlapping apps never parallel', () => {
  const {blocks} = makeBlocks([
    rec(0, 30, 'Muse'),
    rec(5, 10, 'Slack'),
    rec(10, 10, 'LINE'),
    {start_ms: T0 + 12 * MIN, end_ms: T0 + 40 * MIN, app: 'Edge',
      title: 'video', kind: 'foreground', passive: true,
      meta: {source: 'media-session', package: 'com.microsoft.emmx'}},
    rec(35, 10, 'Bumble'),
  ], {deviceType: 'phone', windowStartMs: T0,
    windowEndMs: T0 + 60 * MIN});
  for (let i = 1; i < blocks.length; i++) {
    assert.ok(blocks[i].start_ms >= blocks[i - 1].end_ms,
        `overlap ${blocks[i-1].app} / ${blocks[i].app}`);
  }
});

test('phone blocks: per-item >=3min, cluster is an attribute', () => {
  const {blocks} = makeBlocks([
    rec(0, 5, 'Edge'), rec(6, 2, 'Gmail'), rec(9, 5, 'Slack'),
    rec(15, 5, 'LINE'), rec(21, 5, 'Mercari'),
    rec(27, 30, '勉強より、パパ活。'),
  ], {deviceType: 'phone', windowStartMs: T0, windowEndMs: T0 + 90 * MIN});
  // Gmail 2min is below the several-minutes threshold.
  assert.deepEqual(blocks.map((b) => [b.app, b.cluster]), [
    ['Edge', 'Internet Browsing'],
    ['Slack', 'Social・Work'],
    ['LINE', 'Personal'],
    ['Mercari', 'Economy'],
    ['勉強より、パパ活。', 'Personal'],
  ]);
});

test('round-trip: Muse ⇄ Calendar alternation is one episode, ' +
    'split from surroundings', () => {
      const phone = {device: 'android', source: 'screentime-bridge'};
      const records = [
        rec(0, 10, 'Slack', phone),
        rec(10, 1, 'Muse', phone),
        rec(11, 0.3, 'Calendar', phone),
        rec(11.3, 1, 'Muse', phone),
        rec(12.3, 0.3, 'Calendar', phone),
        rec(12.6, 1, 'Muse', phone),
        rec(20, 10, 'Edge', phone),
      ];
      const {blocks} = makeBlocks(records, {deviceType: 'phone'});
      const episode = blocks.find((b) => b.pattern);
      assert.ok(episode, JSON.stringify(blocks.map((b) => b.app)));
      assert.equal(episode.app, 'Muse ⇄ Calendar');
      assert.equal(episode.pattern.type, 'round-trip');
      assert.equal(episode.pattern.switches, 4);
      assert.deepEqual(episode.pattern.apps, ['Muse', 'Calendar']);
      // Constituents survive chronologically in the timeline.
      assert.deepEqual(episode.timeline.map((e) => e.app),
          ['Muse', 'Calendar', 'Muse', 'Calendar', 'Muse']);
      assert.ok(blocks.some((b) => b.app === 'Slack'));
      assert.ok(blocks.some((b) => b.app === 'Edge'));
    });

test('round-trip: single long detour A-B-A stays a detour, ' +
    'work/personal never merge', () => {
      const phone = {device: 'android', source: 'screentime-bridge'};
      const detour = makeBlocks([
        rec(0, 10, 'Muse', phone),
        rec(10, 1, 'Calendar', phone),
        rec(11, 10, 'Muse', phone),
      ], {deviceType: 'phone'}).blocks;
      assert.equal(detour.filter((b) => b.pattern).length, 0);
      const swap = makeBlocks([
        rec(0, 1, 'Slack', phone), rec(1, 1, 'LINE', phone),
        rec(2, 1, 'Slack', phone), rec(3, 1, 'LINE', phone),
        rec(4, 1, 'Slack', phone),
      ], {deviceType: 'phone'}).blocks;
      assert.equal(swap.filter((b) => b.pattern).length, 0);
    });

test('parallel media: video playing behind Muse attaches as ' +
    'parallel_media, not Muse media title', () => {
      const phone = {device: 'android', source: 'screentime-bridge'};
      const records = [
        rec(0, 10, 'Muse', phone),
        rec(1, 5, 'Edge', {...phone, passive: true,
          title: 'Some Video',
          meta: {source: 'media-session',
            package: 'com.microsoft.emmx'}}),
      ];
      const {blocks} = makeBlocks(records, {deviceType: 'phone'});
      assert.equal(blocks.length, 1);
      assert.equal(blocks[0].app, 'Muse');
      assert.deepEqual(blocks[0].media_titles, []);
      assert.equal(blocks[0].parallel_media.length, 1);
      assert.equal(blocks[0].parallel_media[0].app, 'Edge');
      assert.equal(blocks[0].parallel_media[0].title, 'Some Video');
      assert.equal(blocks[0].parallel_media[0].in_title, true);
    });

test('parallel media: short clip is description-only, ' +
    'foreground video stays its own block', () => {
      const phone = {device: 'android', source: 'screentime-bridge'};
      const short = makeBlocks([
        rec(0, 20, 'Muse', phone),
        rec(1, 0.2, 'Edge', {...phone, passive: true,
          title: 'Clip',
          meta: {source: 'media-session',
            package: 'com.microsoft.emmx'}}),
      ], {deviceType: 'phone'}).blocks;
      assert.equal(short[0].parallel_media[0].in_title, false);
      const watching = makeBlocks([
        rec(0, 10, 'Edge', phone),
        rec(0, 10, 'Edge', {...phone, passive: true,
          title: 'Some Video',
          meta: {source: 'media-session',
            package: 'com.microsoft.emmx'}}),
      ], {deviceType: 'phone'}).blocks;
      assert.ok(watching.some((b) =>
        (b.media_titles || []).includes('Some Video')));
      assert.equal(watching.flatMap((b) => b.parallel_media).length, 0);
    });

test('short communication: 30s LINE exchange with many actions ' +
    'kept under 3min threshold; low-action short LINE is not', () => {
  const phone = {device: 'android', source: 'screentime-bridge'};
  const busy = makeBlocks([
    rec(0, 10, 'Slack', phone),
    rec(10, 0.5, 'LINE', {...phone,
      meta: {package: 'jp.naver.line.android', interactions: 4,
        transitions: 3}}),
    rec(20, 10, 'Edge', phone),
  ], {deviceType: 'phone'}).blocks;
  const line = busy.find((b) => b.app === 'LINE');
  assert.ok(line, JSON.stringify(busy.map((b) => b.app)));
  assert.equal(line.action_exception, true);
  assert.ok(line.action_count >= 5);
  const quiet = makeBlocks([
    rec(0, 10, 'Slack', phone),
    rec(10, 0.5, 'LINE', phone),
    rec(20, 10, 'Edge', phone),
  ], {deviceType: 'phone'}).blocks;
  assert.equal(quiet.some((b) => b.app === 'LINE'), false);
});

test('connectable: same app across small screen-off gap merges', () => {
  const phone = {device: 'android', source: 'screentime-bridge'};
  const {blocks} = makeBlocks([
    rec(0, 20, 'GameApp', phone),
    {kind: 'screen_off', start_ms: T0 + 20 * MIN,
      end_ms: T0 + 23 * MIN, ...phone},
    rec(23, 15, 'GameApp', phone),
  ], {deviceType: 'phone'});
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].connected_gaps.length, 1);
  assert.equal(blocks[0].connected_gaps[0].kind, 'screen_off');
});

test('idle ScreenTime Bridge foreground forms no block', () => {
  const phone = {device: 'android', source: 'screentime-bridge'};
  const idle = makeBlocks([
    rec(0, 6, 'ScreenTime Bridge', {...phone, input_active: false,
      meta: {package: 'jp.mu.screentimebridge', interactions: 0,
        sessionized_from: 'event'}}),
    rec(10, 10, 'Slack', phone),
  ], {deviceType: 'phone'}).blocks;
  assert.deepEqual(idle.map((b) => b.app), ['Slack']);
  const used = makeBlocks([
    rec(0, 6, 'ScreenTime Bridge', {...phone, input_active: true,
      meta: {package: 'jp.mu.screentimebridge', interactions: 4,
        sessionized_from: 'event'}}),
  ], {deviceType: 'phone'}).blocks;
  assert.deepEqual(used.map((b) => b.app), ['ScreenTime Bridge']);
});


test('audio segment attaches to activity, own block when alone', () => {
  const {blocks} = makeBlocks([
    rec(0, 30, 'Slack'),
    {start_ms: T0 + 5 * MIN, end_ms: T0 + 20 * MIN, app: '会話',
      title: '相談', kind: 'audio', passive: true, source: 'audio',
      meta: {scene: '会話', transcript: '相談', labels: []}},
    {start_ms: T0 + 60 * MIN, end_ms: T0 + 95 * MIN, app: '電車',
      title: 'アナウンス', kind: 'audio', passive: true, source: 'audio',
      meta: {scene: '電車', transcript: '次は青葉町', labels: []}},
  ], {deviceType: 'phone', windowStartMs: T0,
    windowEndMs: T0 + 120 * MIN});
  assert.deepEqual(blocks.map((b) => b.app), ['Slack', '電車']);
  assert.equal(blocks[0].audio_segments[0].scene, '会話');
  // Old records without v3.8 fields get empty sequences.
  assert.deepEqual(blocks[0].audio_segments[0].label_events, []);
  assert.deepEqual(blocks[0].audio_segments[0].transcript_lines, []);
});

test('audio v3.8 label events and transcript lines pass through', () => {
  const {blocks} = makeBlocks([
    {start_ms: T0, end_ms: T0 + 35 * MIN, app: '電車',
      title: 'アナウンス', kind: 'audio', passive: true, source: 'audio',
      meta: {scene: '電車', transcript: '次は青葉町', labels: [],
        speech_seconds: 12.5,
        label_events: [{start_offset_sec: 60, end_offset_sec: 300,
          label: 'Train', score: 0.9}],
        transcript_lines: [{offset_sec: 65, text: '次は青葉町'}]}},
  ], {deviceType: 'phone', windowStartMs: T0,
    windowEndMs: T0 + 120 * MIN});
  const audio = blocks[0].audio_segments[0];
  assert.equal(audio.label_events[0].label, 'Train');
  assert.equal(audio.transcript_lines[0].text, '次は青葉町');
  assert.equal(audio.speech_seconds, 12.5);
});

test('home leave/return pair into an away block, no coordinates', () => {
  const ev = (min, type) => ({start_ms: T0 + min * MIN,
    end_ms: T0 + min * MIN, app: '外出・帰宅', kind: 'event',
    source: 'home-presence', meta: {event_type: type}});
  const {blocks} = makeBlocks([
    ev(60, 'home_leave'), ev(300, 'home_return'),
  ], {deviceType: 'phone', windowStartMs: T0,
    windowEndMs: T0 + 600 * MIN});
  assert.deepEqual(blocks.map((b) => b.app), ['外出中']);
  assert.equal(blocks[0].start_ms, T0 + 60 * MIN);
  assert.equal(blocks[0].end_ms, T0 + 300 * MIN);
  assert.deepEqual(blocks[0].home_events.map((e) => e.type),
      ['home_leave', 'home_return']);
});

test('unpaired home leave stays open to window end', () => {
  const {blocks} = makeBlocks([
    {start_ms: T0 + 60 * MIN, end_ms: T0 + 60 * MIN,
      app: '外出・帰宅', kind: 'event', source: 'home-presence',
      meta: {event_type: 'home_leave'}},
  ], {deviceType: 'phone', windowStartMs: T0,
    windowEndMs: T0 + 600 * MIN});
  assert.deepEqual(blocks.map((b) => b.app), ['外出中']);
  assert.equal(blocks[0].end_ms, T0 + 600 * MIN);
});

/**
 * Calendar-presence point record `min` minutes after T0.
 * @param {number} min
 * @param {string} type 'calendar_leave' | 'calendar_return'.
 * @param {!Object=} meta Extra meta fields.
 * @param {!Object=} extra Record overrides.
 * @return {!Object}
 */
function cp(min, type, meta = {}, extra = {}) {
  return {
    device: 'android', source: 'calendar-presence', kind: 'event',
    start_ms: T0 + min * MIN, end_ms: T0 + min * MIN,
    app: '予定場所',
    title: type === 'calendar_leave' ? 'たぶん出た' : 'たぶん戻った',
    meta: {event_type: type, ...meta},
    ...extra,
  };
}
const CP_OPTS = {deviceType: 'phone', windowStartMs: T0,
  windowEndMs: T0 + 600 * MIN};

test('calendar leave/return pair per ref into absence blocks, ' +
    'no generic fragments', () => {
  const {blocks} = makeBlocks([
    rec(0, 30, 'Slack', {device: 'android',
      source: 'screentime-bridge'}),
    cp(60, 'calendar_leave', {calendar_event_ref: 'ev-a',
      event_title: 'IGLS', confidence: 0.8,
      scheduled_start: new Date(T0 + 60 * MIN).toISOString(),
      scheduled_end: new Date(T0 + 150 * MIN).toISOString()}),
    cp(70, 'calendar_leave', {calendar_event_ref: 'ev-b',
      event_title: '会議', confidence: 70}),
    cp(100, 'calendar_return', {calendar_event_ref: 'ev-b',
      event_title: '会議', confidence: 0.9}),
    cp(140, 'calendar_return', {calendar_event_ref: 'ev-a',
      event_title: 'IGLS', confidence: 0.9}),
  ], CP_OPTS);
  assert.deepEqual(blocks.map((b) => b.app),
      ['Slack', '予定場所', '予定場所']);
  const [a, b] = blocks.slice(1);
  assert.equal(a.title, 'IGLS · 離席');
  assert.equal(a.start_ms, T0 + 60 * MIN);
  assert.equal(a.end_ms, T0 + 140 * MIN);
  assert.equal(a.calendar_presence.paired, true);
  assert.equal(a.calendar_presence.end_source, 'return');
  assert.equal(a.calendar_presence.confidence, 0.8);
  assert.equal(a.calendar_presence.leave_confidence, 0.8);
  assert.equal(a.calendar_presence.return_confidence, 0.9);
  assert.equal(a.calendar_presence.scheduled_start_ms, T0 + 60 * MIN);
  assert.equal(a.calendar_presence.scheduled_end_ms, T0 + 150 * MIN);
  assert.equal(b.title, '会議 · 離席');
  assert.equal(b.end_ms, T0 + 100 * MIN);
});

test('unpaired calendar leave extends to scheduled_end, else ' +
    'window end', () => {
  const scheduled = makeBlocks([
    cp(60, 'calendar_leave', {calendar_event_ref: 'ev-a',
      event_title: 'IGLS', confidence: 0.8,
      scheduled_start: T0 + 60 * MIN,
      scheduled_end: T0 + 150 * MIN}),
  ], CP_OPTS).blocks;
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].end_ms, T0 + 150 * MIN);
  assert.equal(scheduled[0].calendar_presence.paired, false);
  assert.equal(scheduled[0].calendar_presence.end_source,
      'scheduled_end');
  assert.equal(scheduled[0].calendar_presence.return_ms, null);

  const windowed = makeBlocks([
    cp(60, 'calendar_leave', {calendar_event_ref: 'ev-a',
      event_title: 'IGLS'}),
  ], CP_OPTS).blocks;
  assert.equal(windowed[0].end_ms, T0 + 600 * MIN);
  assert.equal(windowed[0].calendar_presence.end_source, 'window_end');

  // A scheduled_end at/before the leave is stale, not an end.
  const stale = makeBlocks([
    cp(60, 'calendar_leave', {calendar_event_ref: 'ev-a',
      event_title: 'IGLS', scheduled_end: T0 + 30 * MIN}),
  ], CP_OPTS).blocks;
  assert.equal(stale[0].end_ms, T0 + 600 * MIN);
  assert.equal(stale[0].calendar_presence.end_source, 'window_end');
});

test('calendar absence under 3min is noise; exactly 3min stays', () => {
  const meta = {calendar_event_ref: 'ev-a', event_title: 'IGLS'};
  assert.deepEqual(makeBlocks([
    cp(60, 'calendar_leave', meta), cp(62, 'calendar_return', meta),
  ], CP_OPTS).blocks, []);
  const kept = makeBlocks([
    cp(60, 'calendar_leave', meta), cp(63, 'calendar_return', meta),
  ], CP_OPTS).blocks;
  assert.equal(kept.length, 1);
  assert.equal(kept[0].span_ms, 3 * MIN);
  // Unpaired leave with under 3min to the window end: noise too.
  assert.deepEqual(makeBlocks([
    cp(598, 'calendar_leave', meta),
  ], CP_OPTS).blocks, []);
});

test('unpaired calendar return annotates the overlapping block, ' +
    'forms none alone', () => {
  const {blocks} = makeBlocks([
    rec(0, 120, 'Slack', {device: 'android',
      source: 'screentime-bridge'}),
    cp(60, 'calendar_return', {calendar_event_ref: 'ev-a',
      event_title: 'IGLS', confidence: 0.75}),
  ], CP_OPTS);
  assert.deepEqual(blocks.map((b) => b.app), ['Slack']);
  assert.deepEqual(blocks[0].calendar_presence_notes, [{
    type: 'calendar_return', at_ms: T0 + 60 * MIN,
    calendar_event_ref: 'ev-a', event_title: 'IGLS',
    confidence: 0.75,
  }]);
  assert.deepEqual(makeBlocks([
    cp(60, 'calendar_return', {calendar_event_ref: 'ev-a',
      event_title: 'IGLS'}),
  ], CP_OPTS).blocks, []);
});

test('duplicate calendar detections collapse; leave-return-leave ' +
    'is two absences', () => {
  const meta = {calendar_event_ref: 'ev-a', event_title: 'IGLS'};
  const {blocks} = makeBlocks([
    cp(60, 'calendar_leave', meta),
    cp(63, 'calendar_leave', meta), // duplicate detection
    cp(120, 'calendar_return', meta),
    cp(122, 'calendar_return', meta), // duplicate detection
    cp(180, 'calendar_leave', meta),
    cp(240, 'calendar_return', meta),
  ], CP_OPTS);
  assert.deepEqual(blocks.map((b) => [b.start_ms, b.end_ms]), [
    [T0 + 60 * MIN, T0 + 120 * MIN],
    [T0 + 180 * MIN, T0 + 240 * MIN],
  ]);
});

test('same-minute leaves for two events both survive dedupe', () => {
  const {blocks} = makeBlocks([
    cp(60, 'calendar_leave', {calendar_event_ref: 'ev-a',
      event_title: 'IGLS'}),
    cp(60, 'calendar_leave', {calendar_event_ref: 'ev-b',
      event_title: '会議'}),
    cp(120, 'calendar_return', {calendar_event_ref: 'ev-a',
      event_title: 'IGLS'}),
    cp(130, 'calendar_return', {calendar_event_ref: 'ev-b',
      event_title: '会議'}),
  ], CP_OPTS);
  assert.deepEqual(blocks.map((b) => b.title),
      ['IGLS · 離席', '会議 · 離席']);
});

test('calendar-presence never fragments: wrong kind, unknown ' +
    'event_type, coordinates in meta', () => {
  const {blocks} = makeBlocks([
    // Kind malformed as foreground with a span: still paired
    // as presence, never a generic 予定場所 activity block.
    cp(60, 'calendar_leave', {calendar_event_ref: 'ev-a',
      event_title: 'IGLS', latitude: 35.681236, longitude: 139.767125},
    {kind: 'foreground', end_ms: T0 + 65 * MIN}),
    cp(120, 'calendar_return', {calendar_event_ref: 'ev-a',
      event_title: 'IGLS', lat: 35.681236, lng: 139.767125}),
    cp(180, 'calendar_arrive', {calendar_event_ref: 'ev-b',
      event_title: '会議'}),
  ], CP_OPTS);
  assert.deepEqual(blocks.map((b) => b.title), ['IGLS · 離席']);
  assert.ok(!JSON.stringify(blocks).includes('35.681236') &&
      !JSON.stringify(blocks).includes('139.767125'),
      'coordinates must not reach blocks');
});

const DAY = Date.parse('2026-12-18T00:00:00+09:00');
const HOUR = 60 * MIN;
const phoneEvent = (hour, type, pkg = null, app = null) => ({
  device: 'android', source: 'screentime-bridge', kind: 'event',
  start_ms: DAY + hour * HOUR, end_ms: DAY + hour * HOUR,
  app, title: pkg, meta: {event_type: type, package: pkg},
});

test('a night that began before midnight is known screen-off time, ' +
    'not an unknown blank', () => {
  const {blocks, coverage} = makeBlocks([
    phoneEvent(-2, 'activity_resumed', 'com.muse', 'Muse'),
    phoneEvent(-1, 'screen_non_interactive'),
    phoneEvent(7, 'screen_interactive'),
    phoneEvent(7, 'activity_resumed', 'com.muse', 'Muse'),
    phoneEvent(8, 'activity_paused', 'com.muse', 'Muse'),
  ], {deviceType: 'phone', windowStartMs: DAY, windowEndMs: DAY + 8 * HOUR});
  assert.equal(coverage.known_gap_ms, 7 * HOUR);
  assert.equal(coverage.unknown_gap_ms, 0);
  assert.equal(coverage.coverage, 1);
  // The 22:00-23:00 use belongs to yesterday.
  assert.deepEqual(blocks.map((b) => b.start_ms), [DAY + 7 * HOUR]);
});

test('an interval across midnight is split between the two days', () => {
  const records = [{device: 'win-home', source: 'pc-agent',
    kind: 'foreground', app: 'Unity.exe', input_active: true,
    start_ms: DAY - HOUR / 2, end_ms: DAY + HOUR}];
  const day = (startMs) => makeBlocks(records, {
    windowStartMs: startMs, windowEndMs: startMs + 24 * HOUR}).blocks;
  assert.deepEqual(day(DAY - 24 * HOUR).map((b) => [b.start_ms, b.end_ms]),
      [[DAY - HOUR / 2, DAY]]);
  assert.deepEqual(day(DAY).map((b) => [b.start_ms, b.end_ms]),
      [[DAY, DAY + HOUR]]);
});

test('away time is not counted as device use; an unreturned leave is ' +
    'not carried into the next day', () => {
  const home = (hour, type) => ({device: 'android', source: 'home-presence',
    kind: 'event', app: 'home', start_ms: DAY + hour * HOUR,
    end_ms: DAY + hour * HOUR, meta: {event_type: type}});
  const window = {deviceType: 'phone', windowStartMs: DAY,
    windowEndMs: DAY + 24 * HOUR};
  const overnight = makeBlocks([home(-3, 'home_leave'),
    home(2, 'home_return')], window);
  assert.deepEqual(overnight.blocks.map((b) => [b.start_ms, b.end_ms]),
      [[DAY, DAY + 2 * HOUR]]);
  assert.equal(overnight.coverage.active_ms, 0);
  assert.equal(makeBlocks([home(-3, 'home_leave')], window).blocks.length, 0);
});

test('coverage does not count a gap inside a block twice', () => {
  const {coverage} = makeBlocks([
    rec(0, 20, 'Unity'),
    {...rec(20, 8, null), kind: 'afk', app: null},
    rec(28, 20, 'Unity'),
  ], {windowStartMs: T0, windowEndMs: T0 + 96 * MIN});
  // One 48min block, 48min unknown: half the window.
  assert.equal(coverage.coverage, 0.5);
});

test('collector names become reading names; bare desktop is no block',
    () => {
      const names = ['Unity.exe', 'Code.exe', 'msedge.exe', 'excluded'];
      const {blocks} = makeBlocks([
        ...names.map((app, i) => rec(i * 30, 10, app)),
        rec(130, 10, '(none)'),
      ]);
      assert.deepEqual(blocks.map((b) => b.app),
          ['Unity', 'Visual Studio Code', 'Microsoft Edge', '記録除外']);
    });

test('places: leaving opens a journey, arriving closes it, home is no block', () => {
  const at = (min, type, title, meta = {}) => ({start_ms: T0 + min * MIN,
    end_ms: T0 + min * MIN, kind: 'event', source: 'place', title,
    meta: {event_type: type, ...meta}});
  const window = {deviceType: 'phone', windowStartMs: T0,
    windowEndMs: T0 + 1440 * MIN};
  const summary = (events, options = window) =>
    makeBlocks(events, options).blocks.map((b) =>
      [(b.start_ms - T0) / MIN, (b.end_ms - T0) / MIN, b.app, b.title]);
  const home = {home: true};
  const day = [
    at(730, 'place_leave', '家', home),
    at(775, 'place_arrive', '大学', {transport: '乗り物30分・徒歩12分'}),
    at(1090, 'place_leave', '大学'), at(1140, 'place_arrive', '家', home),
    at(1200, 'place_leave', '家', home), at(1225, 'place_arrive', '家', home),
  ];
  assert.deepEqual(summary(day), [
    [730, 775, '移動', '家 → 大学'], [775, 1090, '滞在', '大学'],
    [1090, 1140, '移動', '大学 → 家'], [1200, 1225, '移動', '外出'],
  ]);
  // Still out: 外出中 until the run, and the same calendar key later.
  assert.deepEqual(summary(day.slice(0, 1), {...window, nowMs: T0 + 760 * MIN,
    windowEndMs: T0 + 760 * MIN}), [[730, 760, '移動', '外出中']]);
  // Out overnight: the stay is shared by the two days.
  assert.deepEqual(summary([at(-90, 'place_arrive', '宿'),
    at(600, 'place_leave', '宿')]).slice(0, 1), [[0, 600, '滞在', '宿']]);
  // A leave seen first still says where the day began.
  assert.deepEqual(summary([at(600, 'place_leave', '宿')])[0],
      [0, 600, '滞在', '宿']);
  // Being out is neither phone use nor proof of recording.
  const {coverage} = makeBlocks(day, window);
  assert.equal(coverage.active_ms, 0);
  assert.equal(coverage.recorded_span_ms, 0);
});

test('places and notes leave the phone\'s own blocks alone', () => {
  const use = {source: 'pc-agent', kind: 'foreground', app: 'Edge',
    start_ms: T0, end_ms: T0 + 30 * MIN, input_active: true};
  const {blocks} = makeBlocks([use, {source: 'note', kind: 'event',
    title: '感じたこと', start_ms: T0 + MIN, end_ms: T0 + MIN, meta: {}}],
  {windowStartMs: T0, windowEndMs: T0 + 60 * MIN});
  assert.deepEqual(blocks.map((b) => b.app), ['Edge']);
});

test('a Claude Code block tells the latest result, not the first', () => {
  const base = Date.parse('2026-12-17T09:00:00+09:00');
  const session = (from, to, result) => ({
    device: 'mac-home', source: 'claude-hook', kind: 'session',
    start_ms: base + from * 60_000, end_ms: base + to * 60_000,
    app: 'Claude Code',
    title: '地図を直して', project: '地図', input_active: false, passive: true,
    meta: {context: {cwd: '/Users/u/地図', prompts: ['地図を直して'],
      ...(result ? {result} : {})}},
  });
  const {blocks} = makeBlocks([
    session(0, 10, '調べました'),
    session(11, 20, '矢印の向きを直しました'),
    session(21, 25),
  ]);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].context.result, '矢印の向きを直しました');
  const {description, summary} = eventBodyForBlock(
      'mac-home', '2026-12-17', blocks[0]);
  assert.match(description, /^09:20 結果：矢印の向きを直しました$/m);
  assert.doesNotMatch(summary, /矢印/);
});
