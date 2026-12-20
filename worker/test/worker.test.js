// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Tests for the activity-logging Worker (index.js): auth
 * separation, ingest idempotency, exclusion list, domain stripping, heartbeat
 * silence, records/blocks reads, nightly cron (disabled + enabled calendar,
 * 40-insert split across runs), and the report endpoint. D1 is the node:sqlite
 * stub with the real schema (d1-stub.js).
 */

import assert from 'node:assert/strict';
import {test} from 'node:test';

import worker, {afternoonFocus, runNightly,
  sanitizePersonaConfig} from '../index.js';
import {makeD1Stub} from './d1-stub.js';

const MIN = 60_000;
const READ_TOKEN = 'read-token-for-tests';
const WIN_TOKEN = 'win-token-for-tests';
const ANDROID_TOKEN = 'android-token-for-tests';
const LEGACY_TOKEN = 'legacy-token-for-tests';

/**
 * Fresh env per test: D1 stub + per-device tokens + read token.
 * @param {!Object=} extra
 * @return {!Object}
 */
function makeEnv(extra = {}) {
  return {
    DB: makeD1Stub(),
    DEVICE_TOKENS: JSON.stringify({
      'win-home': WIN_TOKEN,
      'android': ANDROID_TOKEN,
    }),
    READ_TOKEN,
    ...extra,
  };
}

/**
 * Dispatches one request through the Worker, parsing JSON.
 * @param {!Object} env
 * @param {string} path
 * @param {{method: (string|undefined), token: (string|undefined),
 *     body: (*|undefined)}=} options
 * @return {!Promise<{status: number, json: !Object}>}
 */
async function callJson(env, path, {method = 'GET', token, body} = {}) {
  const headers = {};
  if (token !== undefined) headers['authorization'] = 'Bearer ' + token;
  let payload;
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = typeof body === 'string' ? body : JSON.stringify(body);
  }
  const response = await worker.fetch(
      new Request('https://worker.test' + path,
          {method, headers, body: payload}),
      env);
  return {status: response.status, json: await response.json()};
}

/**
 * A foreground record on 2026-12-17 JST.
 * @param {number} startMin Minutes after 09:00 JST.
 * @param {number} durMin
 * @param {string} app
 * @param {!Object=} extra
 * @return {!Object}
 */
function record(startMin, durMin, app, extra = {}) {
  const base = Date.parse('2026-12-17T09:00:00+09:00');
  return {
    device: 'win-home', source: 'pc-agent', kind: 'foreground',
    start: new Date(base + startMin * MIN).toISOString(),
    end: new Date(base + (startMin + durMin) * MIN).toISOString(),
    app,
    idempotency_key: `win-home:${startMin}:${app}`,
    ...extra,
  };
}

/**
 * Ingests records for win-home and asserts success.
 * @param {!Object} env
 * @param {!Array<!Object>} records
 * @param {!Object=} extraBody
 * @return {!Promise<!Object>} Response JSON.
 */
async function ingest(env, records, extraBody = {}) {
  const {status, json} = await callJson(env, '/ingest', {
    method: 'POST', token: WIN_TOKEN,
    body: {device: 'win-home', records, ...extraBody},
  });
  assert.equal(status, 200, JSON.stringify(json));
  return json;
}

test('auth separation: read token cannot write, device token cannot ' +
    'read, wrong-device token cannot write', async () => {
  const env = makeEnv();
  const body = {device: 'win-home', records: [record(0, 10, 'Unity')]};
  assert.equal((await callJson(env, '/ingest',
      {method: 'POST', token: READ_TOKEN, body})).status, 401);
  assert.equal((await callJson(env, '/ingest',
      {method: 'POST', token: ANDROID_TOKEN, body})).status, 401);
  assert.equal((await callJson(env, '/ingest',
      {method: 'POST', body})).status, 401);
  assert.equal((await callJson(env, '/heartbeat', {
    method: 'POST', token: READ_TOKEN, body: {device: 'win-home'},
  })).status, 401);
  for (const path of ['/health/devices', '/report/latest',
    '/records?device=win-home&from=2026-12-17&to=2026-12-18',
    '/blocks?device=win-home&date=2026-12-17']) {
    assert.equal((await callJson(env, path, {token: WIN_TOKEN})).status,
        401, path);
    assert.equal((await callJson(env, path, {})).status, 401, path);
  }
  // Nothing was stored by the rejected writes.
  const health = await callJson(env, '/health/devices',
      {token: READ_TOKEN});
  assert.equal(health.status, 200);
  assert.ok(health.json.devices.every(
      (d) => d.last_ingest_ms === null));
});

test('legacy WRITE_TOKEN maps to device android only', async () => {
  const env = makeEnv({WRITE_TOKEN: LEGACY_TOKEN});
  const ok = await callJson(env, '/heartbeat', {
    method: 'POST', token: LEGACY_TOKEN, body: {device: 'android'},
  });
  assert.equal(ok.status, 200);
  const denied = await callJson(env, '/heartbeat', {
    method: 'POST', token: LEGACY_TOKEN, body: {device: 'win-home'},
  });
  assert.equal(denied.status, 401);
});

test('ingest stores records, computes clock offset, is idempotent',
    async () => {
      const env = makeEnv();
      const sentAt = new Date(Date.now() - 5000).toISOString();
      const first = await ingest(env,
          [record(0, 30, 'Unity'), record(30, 10, 'Slack')],
          {sent_at: sentAt});
      assert.equal(first.inserted, 2);
      assert.equal(first.duplicates, 0);
      assert.ok(Math.abs(first.clock_offset_ms - 5000) < 2000,
          `offset ${first.clock_offset_ms}`);
      // Agent retry of the same batch: no duplicates stored.
      const retry = await ingest(env,
          [record(0, 30, 'Unity'), record(30, 10, 'Slack')],
          {sent_at: sentAt});
      assert.equal(retry.inserted, 0);
      assert.equal(retry.duplicates, 2);
      const {json} = await callJson(env,
          '/records?device=win-home&from=2026-12-17&to=2026-12-18',
          {token: READ_TOKEN});
      assert.equal(json.count, 2);
      assert.equal(json.records[0].app, 'Unity');
      assert.ok(Math.abs(json.records[0].clock_offset_ms - 5000) < 2000);
    });

test('re-ingest backfills a null title, never overwrites one',
    async () => {
      const env = makeEnv();
      const base = {...record(0, 30, 'Claude Code'),
        idempotency_key: 'win-home:log-harvest:s1:backfill'};
      await ingest(env, [base]);
      // Same key, now with a title: stored title fills in.
      const filled = await ingest(env,
          [{...base, title: 'implement title capture'}]);
      assert.equal(filled.inserted, 1);
      let {json} = await callJson(env,
          '/records?device=win-home&from=2026-12-17&to=2026-12-18',
          {token: READ_TOKEN});
      assert.equal(json.count, 1);
      assert.equal(json.records[0].title, 'implement title capture');
      // A later re-send with a different title does not overwrite.
      const again = await ingest(env, [{...base, title: 'other'}]);
      assert.equal(again.inserted, 0);
      ({json} = await callJson(env,
          '/records?device=win-home&from=2026-12-17&to=2026-12-18',
          {token: READ_TOKEN}));
      assert.equal(json.records[0].title, 'implement title capture');
    });

test('re-ingest replaces a trivial title, never a substantive one',
    async () => {
      const env = makeEnv();
      const base = {...record(0, 30, 'Claude Code'),
        idempotency_key: 'win-home:log-harvest:s2:trivial'};
      await ingest(env, [{...base, title: '!build.sh'}]);
      // Trivial incoming does not replace trivial stored.
      let res = await ingest(env, [{...base, title: '/exit'}]);
      assert.equal(res.inserted, 0);
      // Substantive incoming replaces trivial stored (re-harvest fix).
      res = await ingest(env, [{...base, title: 'fix the build'}]);
      assert.equal(res.inserted, 1);
      let {json} = await callJson(env,
          '/records?device=win-home&from=2026-12-17&to=2026-12-18',
          {token: READ_TOKEN});
      assert.equal(json.records[0].title, 'fix the build');
      // Neither trivial nor other substantive overwrites it now.
      res = await ingest(env, [{...base, title: '/exit'}]);
      assert.equal(res.inserted, 0);
      res = await ingest(env, [{...base, title: 'something else'}]);
      assert.equal(res.inserted, 0);
      ({json} = await callJson(env,
          '/records?device=win-home&from=2026-12-17&to=2026-12-18',
          {token: READ_TOKEN}));
      assert.equal(json.records[0].title, 'fix the build');
    });

test('ingest rejects invalid records individually, keeps valid ones',
    async () => {
      const env = makeEnv();
      const json = await ingest(env, [
        record(0, 10, 'Unity'),
        {device: 'win-home', start: 'not-a-date', end: 'also-not'},
        {...record(20, 10, 'Slack'), device: 'mac-home'},
        {...record(40, -5, 'Docs')}, // end before start
      ]);
      assert.equal(json.inserted, 1);
      assert.equal(json.rejected, 3);
      assert.equal(json.errors.length, 3);
    });

test('privacy: full URL stripped to domain unless allow_full_url',
    async () => {
      const env = makeEnv();
      await ingest(env, [
        record(0, 10, 'Chrome', {
          title: 'Some page',
          meta: {url: 'https://www.amazon.co.jp/dp/SECRET?tag=x'},
        }),
        record(10, 10, 'Chrome', {
          title: 'Allowed page',
          domain: 'https://example.com/some/path?q=1',
          meta: {url: 'https://example.com/some/path?q=1',
            allow_full_url: true},
        }),
      ]);
      const {json} = await callJson(env,
          '/records?device=win-home&from=2026-12-17&to=2026-12-18',
          {token: READ_TOKEN});
      assert.equal(json.records[0].domain, 'www.amazon.co.jp');
      assert.equal(json.records[0].meta.url, undefined);
      assert.ok(!JSON.stringify(json.records[0]).includes('SECRET'));
      assert.equal(json.records[1].domain, 'example.com');
      assert.equal(json.records[1].meta.url,
          'https://example.com/some/path?q=1');
    });

test('exclusion list drops matching title/domain, counts them',
    async () => {
      const env = makeEnv({
        EXCLUDE_PATTERNS: JSON.stringify(['bank', 'private.example']),
      });
      const json = await ingest(env, [
        record(0, 10, 'Chrome', {title: 'My Bank account',
          domain: 'bank.example'}),
        record(10, 10, 'Chrome', {title: 'Diary',
          domain: 'private.example'}),
        record(20, 10, 'Unity'),
      ]);
      assert.equal(json.excluded, 2);
      assert.equal(json.inserted, 1);
      const {json: stored} = await callJson(env,
          '/records?device=win-home&from=2026-12-17&to=2026-12-18',
          {token: READ_TOKEN});
      assert.equal(stored.count, 1);
      assert.equal(stored.records[0].app, 'Unity');
    });

test('heartbeat + health: silent flag for stale and never-seen ' +
    'devices', async () => {
  const env = makeEnv();
  // win-home heartbeats now; android has a token but never appears.
  await callJson(env, '/heartbeat', {
    method: 'POST', token: WIN_TOKEN,
    body: {device: 'win-home', sent_at: new Date().toISOString()},
  });
  let health = (await callJson(env, '/health/devices',
      {token: READ_TOKEN})).json;
  const win = health.devices.find((d) => d.device === 'win-home');
  const android = health.devices.find((d) => d.device === 'android');
  assert.equal(win.silent, false);
  assert.ok(win.last_heartbeat_ms > 0);
  assert.equal(android.silent, true);
  assert.equal(android.last_heartbeat_ms, null);
  assert.deepEqual(health.silent_devices, ['android']);
  // Age win-home's heartbeat past 26h directly in the stub.
  env.DB._db.prepare(
      'UPDATE devices SET last_heartbeat_ms = ? WHERE device = ?')
      .run(Date.now() - 27 * 3600_000, 'win-home');
  health = (await callJson(env, '/health/devices',
      {token: READ_TOKEN})).json;
  assert.equal(
      health.devices.find((d) => d.device === 'win-home').silent, true);
});

test('GET /blocks computes on demand with coverage', async () => {
  const env = makeEnv();
  await ingest(env, [
    record(0, 60, 'Unity', {project: 'example-project'}),
    record(60, 1, 'Chrome', {domain: 'amazon.co.jp'}),
    record(61, 59, 'Unity', {project: 'example-project'}),
  ]);
  const {status, json} = await callJson(env,
      '/blocks?device=win-home&date=2026-12-17', {token: READ_TOKEN});
  assert.equal(status, 200);
  assert.equal(json.source, 'computed');
  assert.equal(json.blocks.length, 1);
  assert.equal(json.blocks[0].app, 'Unity');
  assert.equal(json.blocks[0].active_ms, 119 * MIN);
  assert.equal(json.blocks[0].detours.length, 1);
  assert.ok(json.coverage.recorded_span_ms >= 120 * MIN);
  assert.ok(json.coverage.unknown_gap_ms > 0);
});

test('nightly cron without calendar config: stores blocks + report, ' +
    'no fake writes', async () => {
  const env = makeEnv();
  await ingest(env, [record(0, 60, 'Unity'), record(70, 10, 'Slack')]);
  await callJson(env, '/heartbeat', {
    method: 'POST', token: WIN_TOKEN, body: {device: 'win-home'},
  });
  // 2026-12-18 00:15 JST, just after the target day closes.
  const nowMs = Date.parse('2026-12-18T00:15:00+09:00');
  const report = await worker.scheduled({scheduledTime: nowMs}, env, {});
  assert.equal(report.date, '2026-12-17');
  assert.equal(report.devices['win-home'].block_count, 2);
  assert.equal(report.devices['win-home'].calendar.enabled, false);
  assert.ok(report.silent_devices.includes('android'));
  assert.ok(report.devices['win-home'].coverage.coverage > 0);
  // Blocks now served from storage, unwritten.
  const {json} = await callJson(env,
      '/blocks?device=win-home&date=2026-12-17', {token: READ_TOKEN});
  assert.equal(json.source, 'stored');
  assert.equal(json.blocks.length, 2);
  assert.ok(json.blocks.every((b) => b.written === false));
  // Report endpoint returns it.
  const latest = (await callJson(env, '/report/latest',
      {token: READ_TOKEN})).json;
  assert.equal(latest.report.date, '2026-12-17');
  // Outside 00:15-01:00 JST the scheduled handler does nothing.
  const noon = Date.parse('2026-12-18T12:00:00+09:00');
  assert.equal(await worker.scheduled({scheduledTime: noon}, env, {}),
      null);
  const midnight = Date.parse('2026-12-18T00:00:00+09:00');
  assert.equal(await worker.scheduled({scheduledTime: midnight}, env, {}),
      null);
  const lastRun = Date.parse('2026-12-18T01:00:00+09:00');
  assert.equal((await worker.scheduled({scheduledTime: lastRun}, env, {}))
      .date, '2026-12-17');
});

/**
 * Mock Google fetch with an in-memory event store (see
 * calendar.test.js for the fuller version).
 * @return {{fetchFn: function, events: !Map<string, !Object>}}
 */
function makeGoogleMock() {
  const events = new Map();
  let nextId = 1;
  const fetchFn = async (url, init = {}) => {
    const method = init.method || 'GET';
    if (String(url).includes('oauth2.googleapis.com')) {
      return Response.json({access_token: 'access-for-tests'});
    }
    // Like the real API: list is scoped to one calendar and filtered
    // by the privateExtendedProperty marker.
    const parsed = new URL(String(url));
    const calendarId = decodeURIComponent(
        parsed.pathname.split('/calendars/')[1].split('/')[0]);
    if (method === 'GET') {
      const marker = (parsed.searchParams.get('privateExtendedProperty') ||
          '').split('=').slice(1).join('=');
      const items = [...events.values()].filter((e) =>
        e._calendar === calendarId &&
        e.extendedProperties.private.activityLogMarker === marker);
      return Response.json({items});
    }
    if (method === 'POST') {
      const id = 'event-' + nextId++;
      events.set(id, {id, _calendar: calendarId, ...JSON.parse(init.body)});
      return Response.json({id});
    }
    if (method === 'DELETE') {
      events.delete(decodeURIComponent(String(url).split('/').pop()));
      return new Response(null, {status: 204});
    }
    return new Response(null, {status: 405});
  };
  return {fetchFn, events};
}

test('nightly cron with calendar: 40-insert split across runs, ' +
    'event ids stored', async () => {
  const env = makeEnv({
    GOOGLE_CLIENT_ID: 'client-id-for-tests',
    GOOGLE_CLIENT_SECRET: 'client-secret-for-tests',
    GOOGLE_REFRESH_TOKEN: 'refresh-token-for-tests',
    CALENDAR_IDS: JSON.stringify({pc: 'pc-cal', smartphone: 'phone-cal'}),
  });
  // 90 separate 5-minute blocks on win-home (10min apart, distinct
  // apps so nothing merges).
  const records = Array.from({length: 90}, (_, i) =>
    record(i * 10, 5, 'App' + i));
  await ingest(env, records);
  const mock = makeGoogleMock();
  const nowMs = Date.parse('2026-12-18T00:15:00+09:00');
  const first = await runNightly(env, nowMs, {fetchFn: mock.fetchFn});
  assert.equal(first.devices['win-home'].block_count, 90);
  assert.equal(first.devices['win-home'].calendar.inserted, 40);
  assert.equal(first.devices['win-home'].calendar.remaining_inserts, 50);
  const second = await runNightly(env, nowMs + 5 * MIN,
      {fetchFn: mock.fetchFn});
  assert.equal(second.devices['win-home'].calendar.inserted, 40);
  assert.equal(second.devices['win-home'].calendar.kept, 40);
  const third = await runNightly(env, nowMs + 10 * MIN,
      {fetchFn: mock.fetchFn});
  assert.equal(third.devices['win-home'].calendar.inserted, 10);
  assert.equal(third.devices['win-home'].calendar.remaining_inserts, 0);
  assert.equal(mock.events.size, 90);
  const {json} = await callJson(env,
      '/blocks?device=win-home&date=2026-12-17', {token: READ_TOKEN});
  assert.equal(json.blocks.length, 90);
  assert.ok(json.blocks.every(
      (b) => b.written === true && b.calendar_event_id));
});

test('unknown paths 404; root identifies the service', async () => {
  const env = makeEnv();
  assert.equal((await callJson(env, '/nope', {token: READ_TOKEN})).status,
      404);
  const root = await callJson(env, '/', {});
  assert.equal(root.status, 200);
  assert.equal(root.json.service, 'activity-logging');
});

test('GET /status: device token sees own status only; read token ' +
    'and other devices rejected', async () => {
  const env = makeEnv({WRITE_TOKEN: LEGACY_TOKEN});
  // android heartbeat + one nightly report with coverage for android.
  await callJson(env, '/heartbeat', {
    method: 'POST', token: ANDROID_TOKEN,
    body: {device: 'android', sent_at: Date.now()},
  });
  await env.DB.prepare(
      'INSERT INTO daily_reports (date, report, created_at_ms) ' +
      'VALUES (?, ?, ?)').bind('2026-12-17', JSON.stringify({
    date: '2026-12-17',
    devices: {
      android: {coverage: {
        coverage: 0.8, recorded_span_ms: 1000, active_ms: 900,
        unknown_gap_ms: 200,
      }},
      'win-home': {coverage: {coverage: 0.5}},
    },
  }), Date.now()).run();

  const ok = await callJson(env, '/status?device=android',
      {token: ANDROID_TOKEN});
  assert.equal(ok.status, 200);
  assert.equal(ok.json.device, 'android');
  assert.ok(ok.json.last_heartbeat_ms > 0);
  assert.equal(ok.json.silent, false);
  // win-home never heartbeated: named as silent, nothing more.
  assert.deepEqual(ok.json.silent_devices, ['win-home']);
  assert.equal(ok.json.coverage_days.length, 1);
  assert.equal(ok.json.coverage_days[0].date, '2026-12-17');
  assert.equal(ok.json.coverage_days[0].coverage, 0.8);
  // Calendar writer unconfigured in this env: reported, not hidden.
  assert.equal(ok.json.calendar.enabled, false);
  assert.match(ok.json.calendar.reason, /calendar_not_configured/);
  // No other device's data leaks into the response.
  assert.ok(!JSON.stringify(ok.json).includes('0.5'));

  // Legacy token also works for android (current APK), nothing else.
  const legacy = await callJson(env, '/status?device=android',
      {token: LEGACY_TOKEN});
  assert.equal(legacy.status, 200);
  // Another device's token, the read token, and no token: rejected.
  for (const token of [WIN_TOKEN, READ_TOKEN, undefined]) {
    const res = await callJson(env, '/status?device=android', {token});
    assert.equal(res.status, 401);
  }
  // Missing device parameter is a 400, not an auth bypass.
  const noDevice = await callJson(env, '/status', {token: ANDROID_TOKEN});
  assert.equal(noDevice.status, 400);
});

test('muse-annotation ingest: defaults, date+range idempotency, ' +
    'title replacement', async () => {
  const env = makeEnv();
  const ann = (title) => ({
    source: 'muse-annotation',
    start: '2026-12-17T10:00:00+09:00',
    end: '2026-12-17T10:30:00+09:00',
    title,
  });
  const first = await ingest(env, [ann('最初の要約')]);
  assert.equal(first.inserted, 1);
  const retry = await ingest(env, [ann('最初の要約')]);
  assert.equal(retry.inserted, 0);
  const revised = await ingest(env, [ann('直した要約')]);
  assert.equal(revised.inserted, 1);
  const {json} = await callJson(env,
      '/records?device=win-home&from=2026-12-17&to=2026-12-18',
      {token: READ_TOKEN});
  assert.equal(json.count, 1);
  assert.equal(json.records[0].source, 'muse-annotation');
  assert.equal(json.records[0].kind, 'annotation');
  assert.equal(json.records[0].app, 'Muse');
  assert.equal(json.records[0].title, '直した要約');
});

test('persona: env fallback, device-token-only auth, PUT overrides ' +
    'env for blocking', async () => {
  const env = makeEnv({PERSONA_CONFIG: JSON.stringify({
    enabled: true, observed: ['Slack', 'LINE'], increase: [],
    decrease: ['勉強より、パパ活。'],
  })});
  // GET falls back to env before any device save.
  const before = await callJson(env, '/persona?device=android',
      {token: ANDROID_TOKEN});
  assert.equal(before.status, 200, JSON.stringify(before.json));
  assert.equal(before.json.source, 'env');
  assert.deepEqual(before.json.persona.observed, ['Slack', 'LINE']);
  assert.deepEqual(before.json.persona.increase, []);
  assert.deepEqual(before.json.persona.decrease, ['勉強より、パパ活。']);
  // Afternoon focus = increase + observed (observed only here).
  assert.deepEqual(before.json.afternoon_focus.apps, ['Slack', 'LINE']);
  // Read token, another device's token, no token: all rejected.
  for (const token of [READ_TOKEN, WIN_TOKEN, undefined]) {
    assert.equal((await callJson(env, '/persona?device=android',
        {token})).status, 401);
    assert.equal((await callJson(env, '/persona?device=android', {
      method: 'PUT', token, body: {observed: ['Slack']},
    })).status, 401);
  }
  assert.equal((await callJson(env, '/persona',
      {token: ANDROID_TOKEN})).status, 400);
  // Quick change: Bumble becomes observed, game stays decrease.
  const put = await callJson(env, '/persona?device=android', {
    method: 'PUT', token: ANDROID_TOKEN,
    body: {enabled: true, observed: ['Slack', 'LINE', 'Bumble'],
      increase: [], decrease: ['勉強より、パパ活。']},
  });
  assert.equal(put.status, 200, JSON.stringify(put.json));
  assert.equal(put.json.source, 'device');
  assert.ok(put.json.updated_at_ms > 0);
  const after = await callJson(env, '/persona?device=android',
      {token: ANDROID_TOKEN});
  assert.equal(after.json.source, 'device');
  assert.deepEqual(after.json.persona.observed,
      ['Slack', 'LINE', 'Bumble']);
  // Blocking uses the stored lists, not env: Bumble is observed now.
  const base = Date.parse('2026-12-17T09:00:00+09:00');
  const phoneRec = (startMin, app) => ({
    device: 'android', source: 'screentime-bridge', kind: 'foreground',
    start: new Date(base + startMin * MIN).toISOString(),
    end: new Date(base + (startMin + 10) * MIN).toISOString(),
    app, idempotency_key: `android:${startMin}:${app}`,
  });
  const ing = await callJson(env, '/ingest', {
    method: 'POST', token: ANDROID_TOKEN,
    body: {device: 'android',
      records: [phoneRec(0, 'Bumble'), phoneRec(20, 'Muse')]},
  });
  assert.equal(ing.status, 200, JSON.stringify(ing.json));
  const blocks = await callJson(env,
      '/blocks?device=android&date=2026-12-17', {token: READ_TOKEN});
  assert.deepEqual(blocks.json.blocks.map((b) => [b.app, b.persona]),
      [['Bumble', null], ['Muse', null]]);
});

test('persona validation: cross-list duplicate, bad shapes rejected; ' +
    'names trimmed and de-duplicated', async () => {
  const env = makeEnv();
  const put = (body) => callJson(env, '/persona?device=android',
      {method: 'PUT', token: ANDROID_TOKEN, body});
  assert.equal((await put({observed: ['Slack'],
    decrease: ['slack']})).status, 400);
  assert.equal((await put({observed: 'Slack'})).status, 400);
  assert.equal((await put({observed: [42]})).status, 400);
  assert.equal((await put({observed: ['  ']})).status, 400);
  assert.equal((await put({enabled: 'yes'})).status, 400);
  assert.equal((await put({genericGapMs: -1})).status, 400);
  assert.equal((await put(
      {observed: Array.from({length: 51}, (_, i) => 'App' + i)}))
      .status, 400);
  const ok = await put({enabled: true,
    observed: [' Slack ', 'Slack', 'LINE'], increase: [],
    decrease: ['勉強より、パパ活。']});
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.deepEqual(ok.json.persona.observed, ['Slack', 'LINE']);
  // Sanitizer alone: env JSON string in, normalized config out.
  const {persona, error} = sanitizePersonaConfig(
      '{"enabled":true,"observed":["Slack"]}');
  assert.equal(error, null);
  assert.equal(persona.genericLabel, 'スマホ利用');
  assert.deepEqual(persona.appropriate, []);
  assert.deepEqual(persona.thresholds, {videoMin: 60, gameMin: 20, genericMin: 120});
});

test('afternoon focus: observed time from 12:00 JST to now, ' +
    'server-computed from blocks', async () => {
  const env = makeEnv();
  const at = (hhmm) => Date.parse(`2026-12-17T${hhmm}:00+09:00`);
  const phoneRec = (start, end, app) => ({
    device: 'android', source: 'screentime-bridge', kind: 'foreground',
    start: new Date(at(start)).toISOString(),
    end: new Date(at(end)).toISOString(),
    app, idempotency_key: `android:${start}:${app}`,
  });
  const ing = await callJson(env, '/ingest', {
    method: 'POST', token: ANDROID_TOKEN,
    body: {device: 'android', records: [
      phoneRec('11:00', '11:30', 'Slack'), // morning: excluded
      phoneRec('12:30', '13:00', 'Slack'), // 30 min of focus
      phoneRec('13:10', '13:25', 'LINE'), // 15 min of focus
      phoneRec('13:30', '14:00', 'Muse'), // generic: excluded
    ]},
  });
  assert.equal(ing.status, 200, JSON.stringify(ing.json));
  const persona = {enabled: true, observed: ['Slack', 'LINE'],
    increase: [], decrease: ['勉強より、パパ活。']};
  // Stored blocks only (no day recomputation): store via nightly run.
  await runNightly(env, at('15:00'), {date: '2026-12-17'});
  const focus = await afternoonFocus(
      env, 'android', persona, at('15:00'));
  assert.equal(focus.date, '2026-12-17');
  assert.deepEqual(focus.apps, ['Slack', 'LINE']);
  assert.equal(focus.total_ms, 45 * MIN);
  assert.deepEqual(focus.by_app,
      [{app: 'Slack', ms: 30 * MIN}, {app: 'LINE', ms: 15 * MIN}]);
  // Before noon the window is empty, not negative.
  const morning = await afternoonFocus(
      env, 'android', persona, at('09:00'));
  assert.equal(morning.total_ms, 0);
});

test('D1 write budget: unchanged re-ingest, heartbeat and re-run ' +
    'issue zero write statements', async () => {
  const env = makeEnv();
  // Wrap DB to count write statements (INSERT/UPDATE/DELETE/DDL).
  let writes = 0;
  const inner = env.DB;
  const wrap = (stmt) => ({
    sql: stmt.sql, params: stmt.params,
    bind: (...p) => wrap(stmt.bind(...p)),
    run: async () => {
      if (/^\s*(INSERT|UPDATE|DELETE|CREATE|DROP|ALTER)/i
          .test(stmt.sql)) writes++;
      return stmt.run();
    },
    all: () => stmt.all(),
    first: () => stmt.first(),
  });
  env.DB = {
    prepare: (sql) => wrap(inner.prepare(sql)),
    batch: async (stmts) => {
      const out = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    },
  };
  const records = Array.from({length: 50}, (_, i) =>
    record(i * 10, 5, 'App' + i));
  await ingest(env, records);
  const firstWrites = writes;
  assert.ok(firstWrites >= 50, 'first ingest writes the records');

  writes = 0;
  const retry = await ingest(env, records);
  assert.equal(retry.inserted, 0);
  assert.equal(writes, 0,
      'unchanged whole-day re-send must cost zero D1 writes');

  writes = 0;
  await callJson(env, '/heartbeat', {
    method: 'POST', token: WIN_TOKEN, body: {device: 'win-home'},
  });
  await callJson(env, '/heartbeat', {
    method: 'POST', token: WIN_TOKEN, body: {device: 'win-home'},
  });
  assert.ok(writes <= 1,
      'heartbeats inside the coarsen window write at most once');

  const nowMs = Date.parse('2026-12-18T03:05:00+09:00');
  await runNightly(env, nowMs, {});
  writes = 0;
  await runNightly(env, nowMs + MIN, {});
  assert.equal(writes, 0,
      'converged nightly re-run must cost zero D1 writes');
});

test('D1 rows_read: overlap query uses end index, same set incl. ' +
    'window-spanning record; stored blocks served without rescan',
async () => {
  const env = makeEnv();
  const at = (d, hhmm) => Date.parse(`${d}T${hhmm}:00+09:00`);
  const rec = (key, start, end, app) => ({
    device: 'android', source: 'screentime-bridge', kind: 'foreground',
    start: new Date(start).toISOString(),
    end: new Date(end).toISOString(), app, idempotency_key: key,
  });
  const ing = await callJson(env, '/ingest', {
    method: 'POST', token: ANDROID_TOKEN,
    body: {device: 'android', records: [
      rec('old', at('2026-12-01', '09:00'), at('2026-12-01', '09:10'),
          'OldApp'),
      // Spans the whole target day: must still match the overlap.
      rec('span', at('2026-12-16', '23:00'), at('2026-12-18', '01:00'),
          'SpanApp'),
      rec('in', at('2026-12-17', '10:00'), at('2026-12-17', '10:30'),
          'Slack'),
      rec('after', at('2026-12-19', '09:00'), at('2026-12-19', '09:10'),
          'LaterApp'),
    ]},
  });
  assert.equal(ing.status, 200, JSON.stringify(ing.json));
  const {json} = await callJson(env,
      '/records?device=android&from=2026-12-17&to=2026-12-18',
      {token: READ_TOKEN});
  assert.deepEqual(json.records.map((r) => r.app),
      ['SpanApp', 'Slack']);
  // The overlap query plan uses the end index, not a history scan.
  const plan = env.DB._db.prepare(
      `EXPLAIN QUERY PLAN SELECT * FROM records
       INDEXED BY idx_records_device_end
       WHERE device = ? AND end_ms > ? AND start_ms < ?
       ORDER BY start_ms ASC`)
      .all('android', at('2026-12-17', '00:00'),
          at('2026-12-18', '00:00'))
      .map((r) => r.detail).join(' ');
  assert.match(plan, /idx_records_device_end/);
  // Stored blocks + stored coverage: no records/persona rescan.
  await runNightly(env, at('2026-12-18', '03:00'),
      {date: '2026-12-17'});
  const seen = [];
  const inner = env.DB;
  const wrap = (stmt) => ({
    sql: stmt.sql, params: stmt.params,
    bind: (...args) => wrap(stmt.bind(...args)),
    run: () => stmt.run(),
    all: () => { seen.push(stmt.sql); return stmt.all(); },
    first: () => { seen.push(stmt.sql); return stmt.first(); },
  });
  env.DB = {prepare: (sql) => wrap(inner.prepare(sql)),
    batch: (stmts) => inner.batch(stmts)};
  const blocks = await callJson(env,
      '/blocks?device=android&date=2026-12-17', {token: READ_TOKEN});
  assert.equal(blocks.json.source, 'stored');
  assert.ok(blocks.json.coverage);
  assert.ok(!seen.some((sql) => /FROM records|persona_configs/
      .test(sql)), seen.join('\n'));
});
