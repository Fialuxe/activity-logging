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

import worker, {deviceTypeFor, fetchCloudWork, findCatchUpDate,
  handleCalendar, runNightly}
  from '../index.js';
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

test('re-ingest replaces an injected title with a substantive one',
    async () => {
      const env = makeEnv();
      const base = {...record(0, 30, 'Claude Code'),
        idempotency_key: 'mac-home:claude-hook:s3:injected'};
      await ingest(env,
          [{...base, title: '[Subagent hand-back] finished'}]);
      const res = await ingest(env,
          [{...base, title: 'ブロック表示を直して'}]);
      assert.equal(res.inserted, 1);
      const {json} = await callJson(env,
          '/records?device=win-home&from=2026-12-17&to=2026-12-18',
          {token: READ_TOKEN});
      assert.equal(json.records[0].title, 'ブロック表示を直して');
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

test('exclusion list keeps only the time span of a match, counts it',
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
      const {json: stored} = await callJson(env,
          '/records?device=win-home&from=2026-12-17&to=2026-12-18',
          {token: READ_TOKEN});
      assert.deepEqual(stored.records.map((r) => r.app),
          ['excluded', 'excluded', 'Unity']);
      // Nothing about what it was survives, key included.
      assert.doesNotMatch(JSON.stringify(stored.records),
          /bank|private|diary|Chrome/i);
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
  // Received during the day itself, so noon has nothing to catch up.
  await env.DB.prepare('UPDATE records SET received_at_ms = end_ms').run();
  // 2026-12-18 00:00 JST, as soon as the target day closes.
  const nowMs = Date.parse('2026-12-18T00:00:00+09:00');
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
  // The noon window reflects the current day (morning so far);
  const noon = Date.parse('2026-12-18T12:00:00+09:00');
  assert.equal((await worker.scheduled({scheduledTime: noon}, env, {}))
      .date, '2026-12-18');
  const noonLast = Date.parse('2026-12-18T12:45:00+09:00');
  assert.equal((await worker.scheduled({scheduledTime: noonLast}, env, {}))
      .date, '2026-12-18');
  const midnightLast = Date.parse('2026-12-18T00:45:00+09:00');
  assert.equal((await worker.scheduled(
      {scheduledTime: midnightLast}, env, {})).date, '2026-12-17');
});

test('hourly runs bring today up to date, only when records arrived',
    async () => {
      const env = makeEnv();
      const at = (iso) =>
        worker.scheduled({scheduledTime: Date.parse(iso)}, env, {});
      const arrived = (iso) => env.DB.prepare(
          'UPDATE devices SET last_ingest_ms = ?').bind(Date.parse(iso)).run();
      assert.equal(await at('2026-12-17T10:20:00+09:00'), null);
      await ingest(env, [record(0, 60, 'Unity')]);
      await arrived('2026-12-17T10:05:00+09:00');
      const first = await at('2026-12-17T10:20:00+09:00');
      assert.equal(first.date, '2026-12-17');
      assert.equal(first.devices['win-home'].block_count, 1);
      assert.equal(await at('2026-12-17T11:20:00+09:00'), null);
      await ingest(env, [record(90, 60, 'Rider')]);
      await arrived('2026-12-17T13:00:00+09:00');
      assert.equal((await at('2026-12-17T13:20:00+09:00'))
          .devices['win-home'].block_count, 2);
});

/**
 * Mock Google fetch with an in-memory event store (see
 * calendar.test.js for the fuller version).
 * @return {{fetchFn: function, events: !Map<string, !Object>}}
 */
function makeGoogleMock() {
  const events = new Map();
  const writes = {count: 0};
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
      writes.count++;
      const id = 'event-' + nextId++;
      events.set(id, {id, _calendar: calendarId, ...JSON.parse(init.body)});
      return Response.json({id});
    }
    writes.count++;
    if (method === 'PATCH') {
      const id = decodeURIComponent(String(url).split('/').pop());
      events.set(id, {...events.get(id), ...JSON.parse(init.body)});
      return Response.json({id});
    }
    if (method === 'DELETE') {
      events.delete(decodeURIComponent(String(url).split('/').pop()));
      return new Response(null, {status: 204});
    }
    return new Response(null, {status: 405});
  };
  return {fetchFn, events, writes};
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

test('deviceTypeFor: phone detection independent of persona disable',
    async () => {
  assert.equal(deviceTypeFor('android'), 'phone');
  assert.equal(deviceTypeFor('pixel-9a'), 'phone');
  assert.equal(deviceTypeFor('iphone'), 'phone');
  assert.equal(deviceTypeFor('mac-home'), 'pc');
  assert.equal(deviceTypeFor('win-home'), 'pc');
  // End to end: with a stale enabled PERSONA_CONFIG present, the
  // android device still gets phone treatment — a 1-minute
  // non-exempt foreground block falls under the >=3min phone
  // threshold, while the same block on a PC device is kept.
  const env = makeEnv({PERSONA_CONFIG: JSON.stringify({
    enabled: true, observed: ['Slack'], increase: [], decrease: [],
  })});
  const base = Date.parse('2026-12-17T09:00:00+09:00');
  const rec = (device, startMin, durMin, app) => ({
    device, source: 'test', kind: 'foreground',
    start: new Date(base + startMin * MIN).toISOString(),
    end: new Date(base + (startMin + durMin) * MIN).toISOString(),
    app, idempotency_key: `${device}:${startMin}:${app}`,
  });
  let res = await callJson(env, '/ingest', {
    method: 'POST', token: ANDROID_TOKEN,
    body: {device: 'android', records: [
      rec('android', 0, 1, 'Settings'),
      rec('android', 10, 10, 'Edge'),
    ]},
  });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  res = await callJson(env, '/ingest', {
    method: 'POST', token: WIN_TOKEN,
    body: {device: 'win-home', records: [
      rec('win-home', 0, 1, 'Settings'),
      rec('win-home', 10, 10, 'Edge'),
    ]},
  });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  const phone = await callJson(env,
      '/blocks?device=android&date=2026-12-17', {token: READ_TOKEN});
  assert.deepEqual(phone.json.blocks.map((b) => b.app), ['Edge']);
  const pc = await callJson(env,
      '/blocks?device=win-home&date=2026-12-17', {token: READ_TOKEN});
  assert.deepEqual(pc.json.blocks.map((b) => b.app),
      ['Settings', 'Edge']);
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
      for (const s of stmts) out.push(/^\s*SELECT/i.test(s.sql) ?
          await s.all() : await s.run());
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

test('calendar-presence ingest: meta whitelisted (no coordinates), ' +
    'same-minute events kept, absence block computed', async () => {
  const env = makeEnv();
  const base = Date.parse('2026-12-17T09:00:00+09:00');
  const at = (min) => new Date(base + min * MIN).toISOString();
  const cp = (min, type, ref, eventTitle) => ({
    device: 'android', source: 'calendar-presence', kind: 'event',
    start: at(min), end: at(min), app: '予定場所',
    title: type === 'calendar_leave' ? 'たぶん出た' : 'たぶん戻った',
    meta: {event_type: type, calendar_event_ref: ref,
      event_title: eventTitle, confidence: 0.8,
      scheduled_start: at(60), scheduled_end: at(150),
      latitude: 35.681236, longitude: 139.767125},
  });
  const {status, json} = await callJson(env, '/ingest', {
    method: 'POST', token: ANDROID_TOKEN,
    body: {device: 'android', records: [
      cp(65, 'calendar_leave', 'ev-a', 'IGLS'),
      cp(65, 'calendar_leave', 'ev-b', '会議'),
      cp(140, 'calendar_return', 'ev-a', 'IGLS'),
      cp(100, 'calendar_return', 'ev-b', '会議'),
    ]},
  });
  assert.equal(status, 200, JSON.stringify(json));
  assert.equal(json.inserted, 4);
  const records = await callJson(env,
      '/records?device=android&from=2026-12-17&to=2026-12-18',
      {token: READ_TOKEN});
  assert.equal(records.json.count, 4);
  for (const r of records.json.records) {
    assert.deepEqual(Object.keys(r.meta).sort(),
        ['calendar_event_ref', 'confidence', 'event_title',
          'event_type', 'scheduled_end', 'scheduled_start']);
  }
  const blocks = await callJson(env,
      '/blocks?device=android&date=2026-12-17', {token: READ_TOKEN});
  assert.deepEqual(blocks.json.blocks.map((b) => b.title),
      ['IGLS · 離席', '会議 · 離席']);
  assert.ok(blocks.json.blocks.every((b) => b.app === '予定場所'));
});

test('DB/output optimization: lean indexes, converged run skips ' +
    'calendar list, list asks only diff fields', async () => {
  const env = makeEnv({
    GOOGLE_CLIENT_ID: 'client-id-for-tests',
    GOOGLE_CLIENT_SECRET: 'secret-for-tests',
    GOOGLE_REFRESH_TOKEN: 'refresh-for-tests',
    CALENDAR_IDS: JSON.stringify({pc: 'pc-cal', smartphone: 'phone-cal',
      appropriate: 'appropriate-cal', inappropriate: 'inappropriate-cal'}),
  });
  const indexes = env.DB._db.prepare(
      "SELECT name FROM sqlite_master WHERE type='index'").all()
      .map((r) => r.name);
  assert.ok(!indexes.includes('idx_records_device_start'));
  assert.ok(!indexes.includes('idx_blocks_device_date'));
  assert.ok(!indexes.includes('idx_records_start'));
  assert.ok(indexes.includes('idx_records_event_start'));
  assert.ok(indexes.includes('idx_records_device_end'));
  await ingest(env, [record(0, 30, 'Slack')]);
  const mock = makeGoogleMock();
  let listCalls = 0;
  const listUrls = [];
  const fetchFn = async (url, init) => {
    if ((!init || !init.method || init.method === 'GET') &&
        String(url).includes('/events?')) {
      listCalls++;
      listUrls.push(String(url));
    }
    return mock.fetchFn(url, init);
  };
  const nowMs = Date.parse('2026-12-18T00:15:00+09:00');
  const first = await runNightly(env, nowMs, {fetchFn});
  assert.equal(first.devices['win-home'].calendar.inserted, 1);
  assert.ok(listCalls > 0);
  assert.ok(listUrls.every((u) =>
    decodeURIComponent(u).includes('fields=items(id,summary')));
  // No appropriate/inappropriate empty-view lists for the phone.
  assert.ok(!listUrls.some((u) =>
    u.includes('appropriate-cal') || u.includes('inappropriate-cal')));
  listCalls = 0;
  const second = await runNightly(env, nowMs + MIN, {fetchFn});
  assert.equal(second.devices['win-home'].calendar.kept, 1);
  assert.equal(second.devices['win-home'].calendar.inserted, 0);
  assert.equal(listCalls, 0,
      'converged split run must not list the calendar');
});

const CALENDAR_ENV = {
  GOOGLE_CLIENT_ID: 'client-id-for-tests',
  GOOGLE_CLIENT_SECRET: 'client-secret-for-tests',
  GOOGLE_REFRESH_TOKEN: 'refresh-token-for-tests',
  CALENDAR_IDS: JSON.stringify({pc: 'pc-cal', smartphone: 'phone-cal'}),
};

test('a device token cannot change another device\'s record through a ' +
    'shared idempotency key', async () => {
  const env = makeEnv();
  await ingest(env, [record(0, 60, 'Unity', {idempotency_key: 'shared'})]);
  const {json} = await callJson(env, '/ingest', {
    method: 'POST', token: ANDROID_TOKEN,
    body: {device: 'android', records: [{...record(0, 1, 'X'),
      device: 'android', idempotency_key: 'shared'}]},
  });
  assert.equal(json.rejected, 1);
  assert.equal(json.inserted, 0);
  const {results} = await env.DB.prepare(
      'SELECT device, app, end_ms - start_ms AS ms FROM records').all();
  assert.deepEqual(results, [{device: 'win-home', app: 'Unity', ms: 60 * MIN}]);
});

test('an unreadable exclusion list stores nothing', async () => {
  const env = makeEnv({EXCLUDE_PATTERNS: '["bank",'});
  const {status} = await callJson(env, '/ingest', {
    method: 'POST', token: WIN_TOKEN,
    body: {device: 'win-home', records: [record(0, 5, 'X')]},
  });
  assert.equal(status, 503);
  assert.equal((await env.DB.prepare(
      'SELECT COUNT(*) AS n FROM records').first()).n, 0);
});

test('all devices share one mutation budget per run', async () => {
  const env = makeEnv(CALENDAR_ENV);
  const many = (device, name) => Array.from({length: 60}, (_, i) => ({
    ...record(i * 12, 5, name + i), device,
    idempotency_key: `${device}:${i}`}));
  await ingest(env, many('win-home', 'App'));
  await callJson(env, '/ingest', {method: 'POST', token: ANDROID_TOKEN,
    body: {device: 'android', records: many('android', 'Phone')}});
  const mock = makeGoogleMock();
  const nowMs = Date.parse('2026-12-18T00:00:00+09:00');
  for (let run = 0; run < 3; run++) {
    await runNightly(env, nowMs, {fetchFn: mock.fetchFn});
  }
  assert.equal(mock.events.size, 120);
  // Every block moves: 60 stale + 60 missing per device.
  await env.DB.prepare('UPDATE records SET start_ms = start_ms + 60000, ' +
      'app = app || ?').bind('b').run();
  for (let run = 0; run < 12; run++) {
    mock.writes.count = 0;
    await runNightly(env, nowMs, {fetchFn: mock.fetchFn});
    assert.ok(mock.writes.count <= 44, `${mock.writes.count} writes`);
  }
  assert.equal(mock.events.size, 120);
  assert.ok([...mock.events.values()].every((e) => /\d+b$/.test(e.summary)));
});

test('stale events left by a failed run are removed by the next one',
    async () => {
      const env = makeEnv(CALENDAR_ENV);
      await ingest(env, [record(0, 10, 'Unity'), record(30, 10, 'Slack')]);
      const mock = makeGoogleMock();
      const nowMs = Date.parse('2026-12-18T00:00:00+09:00');
      await runNightly(env, nowMs, {fetchFn: mock.fetchFn});
      await env.DB.prepare('DELETE FROM records WHERE app = ?')
          .bind('Slack').run();
      const failing = (url, init = {}) => init.method === 'DELETE' ?
          Promise.resolve(new Response(null, {status: 500})) :
          mock.fetchFn(url, init);
      await runNightly(env, nowMs, {fetchFn: failing});
      assert.equal(mock.events.size, 2);
      await runNightly(env, nowMs, {fetchFn: mock.fetchFn});
      assert.equal(mock.events.size, 1);
    });

test('catch-up: records that arrive after their day was written are ' +
    'picked up by the later noon runs, once', async () => {
  const env = makeEnv();
  await ingest(env, [record(0, 60, 'Unity')]);
  const at = (iso) => worker.scheduled({scheduledTime: Date.parse(iso)}, env);
  await env.DB.prepare('UPDATE records SET received_at_ms = ?')
      .bind(Date.parse('2026-12-17T10:00:00+09:00')).run();
  await at('2026-12-18T00:45:00+09:00');
  const noon = Date.parse('2026-12-18T12:30:00+09:00');
  assert.equal(await findCatchUpDate(env, noon), null);
  // The laptop wakes at 09:00 and sends yesterday evening.
  await ingest(env, [record(600, 60, 'Rider')]);
  await env.DB.prepare('UPDATE records SET received_at_ms = ? WHERE app = ?')
      .bind(Date.parse('2026-12-18T09:00:00+09:00'), 'Rider').run();
  assert.equal((await at('2026-12-18T12:15:00+09:00')).date, '2026-12-18');
  const caughtUp = await at('2026-12-18T12:30:00+09:00');
  assert.equal(caughtUp.date, '2026-12-17');
  assert.equal(caughtUp.devices['win-home'].block_count, 2);
  assert.equal((await at('2026-12-18T12:45:00+09:00')).date, '2026-12-18');
});

test('records of the Android agent become one phone day', async () => {
  // Field for field what agent-android's Server.kt sends.
  const env = makeEnv();
  const t0 = Date.parse('2026-12-17T21:00:00+09:00');
  const event = (min, type, pkg, app, genre) => ({
    source: 'screentime-bridge', kind: 'event',
    start_ms: t0 + min * MIN, end_ms: t0 + min * MIN,
    ...(app ? {app} : {}), ...(pkg ? {title: pkg} : {}),
    idempotency_key: `android:${t0 + min * MIN}:${type}:${pkg || ''}`,
    meta: {event_type: type, ...(pkg ? {package: pkg} : {}),
      ...(genre ? {genre} : {})},
  });
  const edge = ['com.microsoft.emmx', 'Edge'];
  const self = ['io.github.fialuxe.activitylog', '活動ログ'];
  const records = [
    event(0, 'keyguard_hidden'),
    event(0, 'activity_resumed', ...edge),
    event(40, 'activity_paused', ...edge),
    event(40, 'activity_resumed', ...self),
    event(50, 'screen_non_interactive'),
    {source: 'screentime-bridge', kind: 'foreground',
      start_ms: t0 + 5 * MIN, end_ms: t0 + 30 * MIN, app: 'Edge',
      title: '動画', passive: true, input_active: false,
      idempotency_key: `android:${t0 + 5 * MIN}:play:${edge[0]}`,
      meta: {source: 'media-session', package: edge[0]}},
  ];
  const {status, json} = await callJson(env, '/ingest', {
    method: 'POST', token: ANDROID_TOKEN,
    body: {device: 'android', sent_at: Date.now(), records},
  });
  assert.equal(status, 200);
  assert.equal(json.inserted, records.length);
  const {json: day} = await callJson(env,
      '/blocks?device=android&date=2026-12-17', {token: READ_TOKEN});
  // The agent itself, left open and untouched, is not use.
  assert.deepEqual(day.blocks.map((b) => [b.app, b.span_ms / MIN]),
      [['Edge', 40]]);
  assert.deepEqual(day.blocks[0].media_titles, ['動画']);
});

test('renaming a place or correcting a note replaces the stored title', async () => {
  const env = makeEnv();
  const at = Date.now() - 60_000;
  const send = (source, title) => callJson(env, '/ingest', {method: 'POST',
    token: ANDROID_TOKEN, body: {device: 'android', records: [{source,
      kind: 'event', title, start_ms: at, end_ms: at,
      idempotency_key: `android:${at}:${source}`, meta: {}}]}});
  for (const source of ['place', 'note']) {
    await send(source, '青葉町1丁目');
    await send(source, '大学');
    assert.equal((await env.DB.prepare('SELECT title FROM records WHERE ' +
        'source = ?').bind(source).first()).title, '大学');
  }
});

test('the diary reads calendars through the phone token only, and one ' +
    'refused calendar does not hide the others', async () => {
  const env = makeEnv(CALENDAR_ENV);
  const from = Date.parse('2026-12-18T00:00:00+09:00');
  const asked = [];
  const google = async (url) => {
    if (url.includes('oauth2')) return Response.json({access_token: 't'});
    asked.push(new URL(url));
    if (url.includes('other%40example.com')) {
      return new Response(null, {status: 404});
    }
    return Response.json({items: [
      {summary: 'Nap', description: 'Asleep: 1h 16m',
        start: {dateTime: '2026-12-18T05:13:00+09:00'},
        end: {dateTime: '2026-12-18T06:34:00+09:00'}},
      {summary: '大掃除', start: {date: '2026-12-18'},
        end: {date: '2026-12-19'}},
      {summary: '断った会', start: {dateTime: '2026-12-18T10:00:00+09:00'},
        end: {dateTime: '2026-12-18T11:00:00+09:00'},
        attendees: [{self: true, responseStatus: 'declined'}]},
    ]});
  };
  const call = async (token, extra = {}) => {
    const response = await handleCalendar(new Request('https://w.test/calendar', {
      method: 'POST', headers: {authorization: 'Bearer ' + token},
      body: JSON.stringify({device: 'android', from, to: from + 24 * 60 * MIN,
        ids: ['me@example.com', 'other@example.com', 'me@example.com'],
        ...extra}),
    }), env, google);
    return {status: response.status, json: await response.json()};
  };
  assert.equal((await call(READ_TOKEN)).status, 401);
  assert.equal((await call(WIN_TOKEN)).status, 401);
  assert.equal((await call(WIN_TOKEN, {device: 'win-home'})).status, 403);
  assert.equal((await call(ANDROID_TOKEN, {to: from})).status, 400);
  assert.equal((await call(ANDROID_TOKEN, {ids: 'me'})).status, 400);
  assert.equal(asked.length, 0);
  const {status, json} = await call(ANDROID_TOKEN);
  assert.equal(status, 200);
  assert.equal(asked.length, 2);
  assert.deepEqual(json.calendars, [
    {id: 'me@example.com', events: [
      {title: 'Nap', description: 'Asleep: 1h 16m', all_day: false,
        start_ms: Date.parse('2026-12-18T05:13:00+09:00'),
        end_ms: Date.parse('2026-12-18T06:34:00+09:00')},
      {title: '大掃除', description: '', all_day: true,
        start_ms: Date.UTC(2026, 11, 18), end_ms: Date.UTC(2026, 11, 19)},
    ]},
    {id: 'other@example.com', error: 404},
  ]);
});

test('cloud work is read from pushed commits, once, and only what no ' +
    'hook recorded', async () => {
  const env = makeEnv({GITHUB_TOKEN: 'github-token-for-tests'});
  const at = (hhmm) => `2026-12-18T${hhmm}:00+09:00`;
  const now = Date.parse(at('15:05'));
  const commit = (hhmm, subject, session = 'session_a') => ({
    sha: subject, commit: {author: {date: at(hhmm)},
      message: subject + (session ?
        `\n\nClaude-Session: https://claude.ai/code/${session}` : '')},
  });
  const paths = [];
  const fetchFn = async (url, {headers}) => {
    assert.equal(headers.authorization, 'Bearer github-token-for-tests');
    const path = url.replace('https://api.github.com', '');
    paths.push(path);
    if (path === '/user') return Response.json({login: 'u'});
    if (path.startsWith('/user/repos')) {
      return Response.json([
        {name: '地図', full_name: 'u/map', pushed_at: at('14:00')},
        {name: '図鑑', full_name: 'u/book', pushed_at: at('14:00')},
        {name: '鍵', full_name: 'u/closed', pushed_at: at('14:00')},
        {name: '昔', full_name: 'u/old', pushed_at: '2026-01-01T00:00:00Z'},
      ]);
    }
    if (path.startsWith('/repos/u/closed')) {
      return new Response('{}', {status: 403});
    }
    const push = (ref, after, type = 'push') =>
      ({ref, after, activity_type: type, timestamp: at('14:00')});
    if (path.startsWith('/repos/u/map/activity')) {
      return Response.json([push('b', 'new'), push('b', 'before'),
        push('gone', '000', 'branch_deletion')]);
    }
    if (path.startsWith('/repos/u/book/activity')) {
      return Response.json([push('main', 'book')]);
    }
    if (path.startsWith('/repos/u/map/commits?sha=new&')) {
      return Response.json([
        commit('13:00', '道を足す'), // After a break: a stretch of its own.
        commit('10:40', '矢印の向きを直す'),
        commit('10:20', '手で直した', ''),
        commit('10:10', '別の作業', 'session_b'),
        commit('10:00', '地図を描く'),
      ]);
    }
    if (path.startsWith('/repos/u/book/commits?sha=book&')) {
      return Response.json([commit('12:30', '図を足す'),
        commit('12:00', '図鑑を作る')]);
    }
    throw new Error('unexpected request ' + path);
  };
  // A hook on the owner's computer already recorded the 図鑑 work.
  await callJson(env, '/ingest', {method: 'POST', token: WIN_TOKEN, body: {
    device: 'win-home', records: [{
      source: 'claude-hook', kind: 'session', app: 'Claude Code',
      project: '図鑑', passive: true, start: at('12:00'), end: at('12:29')}],
  }});
  assert.equal(await fetchCloudWork(env, now, fetchFn), 1);
  assert.equal(await fetchCloudWork(env, now, fetchFn), 0);
  assert.ok(!paths.some((p) => p.includes('/u/old/')));

  const report = await runNightly(env, now, {date: '2026-12-18'});
  assert.equal(report.devices['claude-cloud'].silent, false);
  const row = env.DB._db.prepare(
      `SELECT block FROM blocks WHERE device = 'claude-cloud'`).all();
  assert.equal(row.length, 1);
  const block = JSON.parse(row[0].block);
  assert.equal(block.project, '地図');
  assert.equal(block.end_ms - block.start_ms, 40 * MIN);
  assert.equal(block.context.result, '矢印の向きを直す');

  assert.equal(await fetchCloudWork(makeEnv(), now, fetchFn), 0);
  await assert.rejects(fetchCloudWork(env, now,
      async () => new Response('{}', {status: 401})), /401/);
});

test('an added token works beside the first one, for its device only',
    async () => {
      const env = makeEnv({ADDED_DEVICE_TOKENS: '{"win-home":"added"}'});
      const beat = (device, token) => callJson(env, '/heartbeat',
          {method: 'POST', token, body: {device}});
      assert.equal((await beat('win-home', 'added')).status, 200);
      assert.equal((await beat('win-home', WIN_TOKEN)).status, 200);
      assert.equal((await beat('android', 'added')).status, 401);
      env.ADDED_DEVICE_TOKENS = '{broken';
      assert.equal((await beat('win-home', 'added')).status, 401);
      assert.equal((await beat('win-home', WIN_TOKEN)).status, 200);
    });
