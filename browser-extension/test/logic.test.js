// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Tests for the browser extension's pure logic (src/logic.js):
 * domain stripping, exclusion matching, interval building (change /
 * split / gap / afk / lock / audible / excluded / none), state
 * snapshot-restore across service-worker restarts, queue cap,
 * backoff, flush/heartbeat scheduling, and options validation.
 * No chrome.* APIs are involved; run with `node --test`.
 */

import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  AFK_MS, IntervalBuilder, MAX_QUEUE_RECORDS, backoffDelayMs,
  domainOf, enqueueRecords, hostPermissionPattern, matchesExclusion,
  normalizePatterns,
  parseExclusionText, partitionQueueByDevice, schemeOf,
  shouldFlush, shouldHeartbeat,
  validateOptions,
} from '../src/logic.js';

const MIN = 60_000;
const T0 = Date.parse('2026-12-18T09:00:00+09:00');

/**
 * Builder with test defaults.
 * @param {!Object=} config
 * @return {!IntervalBuilder}
 */
function makeBuilder(config = {}) {
  return new IntervalBuilder({device: 'win-home', ...config});
}

/**
 * A tab sample.
 * @param {number} atMs
 * @param {!Object=} fields
 * @return {!Object}
 */
function tab(atMs, fields = {}) {
  return {
    atMs,
    kind: 'tab',
    title: 'Example Domain',
    url: 'https://example.com/path?q=1',
    audible: false,
    inputActive: true,
    ...fields,
  };
}

test('domainOf keeps only http(s) hostnames', () => {
  assert.equal(domainOf('https://www.amazon.co.jp/dp/B000'),
      'www.amazon.co.jp');
  assert.equal(domainOf('http://localhost:8080/x'), 'localhost');
  assert.equal(domainOf('chrome://extensions/'), null);
  assert.equal(domainOf('about:blank'), null);
  assert.equal(domainOf('file:///C:/Users/x/doc.html'), null);
  assert.equal(domainOf('data:text/html,hi'), null);
  assert.equal(domainOf('not a url'), null);
  assert.equal(domainOf(''), null);
  assert.equal(domainOf(null), null);
});

test('schemeOf extracts the scheme', () => {
  assert.equal(schemeOf('https://example.com/'), 'https');
  assert.equal(schemeOf('chrome://newtab/'), 'chrome');
  assert.equal(schemeOf('garbage'), null);
});

test('exclusion matching is case-insensitive substring on title/domain/url',
    () => {
      const patterns = normalizePatterns([' 1Password ', 'BANK', 'bank', '']);
      assert.deepEqual(patterns, ['1password', 'bank']);
      assert.equal(matchesExclusion(patterns,
          {title: '1Password vault', domain: 'example.com'}), true);
      assert.equal(matchesExclusion(patterns,
          {title: 'Home', domain: 'mybank.example'}), true);
      // Path-only match matters when full-URL recording is on.
      assert.equal(matchesExclusion(patterns,
          {title: 'Home', domain: 'example.com',
            url: 'https://example.com/bank/login'}), true);
      assert.equal(matchesExclusion(patterns,
          {title: 'Home', domain: 'example.com'}), false);
      assert.equal(matchesExclusion([], {title: 'bank'}), false);
      assert.deepEqual(parseExclusionText('a\n B \r\n\nc'),
          ['a', 'b', 'c']);
    });

test('record shape follows DESIGN section 3', () => {
  const builder = makeBuilder();
  assert.deepEqual(builder.observe(tab(T0)), []);
  const records = builder.observe(tab(T0 + 2 * MIN, {
    title: 'Other', url: 'https://other.example/',
  }));
  assert.equal(records.length, 1);
  const [record] = records;
  assert.equal(record.device, 'win-home');
  assert.equal(record.source, 'browser-ext');
  assert.equal(record.kind, 'tab');
  assert.equal(record.start, new Date(T0).toISOString());
  assert.equal(record.end, new Date(T0 + 2 * MIN).toISOString());
  assert.equal(record.app, 'Browser');
  assert.equal(record.title, 'Example Domain');
  assert.equal(record.domain, 'example.com');
  assert.equal(record.project, null);
  assert.equal(record.input_active, true);
  assert.equal(record.passive, false);
  assert.equal(record.schema_version, 1);
  assert.equal(record.idempotency_key,
      `win-home:${T0}:browser-ext:tab:example.com`);
  assert.deepEqual(record.meta, {audible: false});
});

test('same tab samples emit nothing until a change', () => {
  const builder = makeBuilder();
  builder.observe(tab(T0));
  assert.deepEqual(builder.observe(tab(T0 + MIN)), []);
  assert.deepEqual(builder.observe(tab(T0 + 2 * MIN)), []);
  const records = builder.close(T0 + 3 * MIN);
  assert.equal(records.length, 1);
  assert.equal(records[0].end, new Date(T0 + 3 * MIN).toISOString());
});

test('title change on the same domain splits the interval', () => {
  const builder = makeBuilder();
  builder.observe(tab(T0));
  const records = builder.observe(tab(T0 + MIN, {title: 'New title'}));
  assert.equal(records.length, 1);
  assert.equal(records[0].title, 'Example Domain');
});

test('long intervals split at 5 minutes', () => {
  const builder = makeBuilder();
  builder.observe(tab(T0));
  const out = [];
  for (let i = 1; i <= 12; i++) out.push(...builder.observe(tab(T0 + i * MIN)));
  // Cuts at +5m and +10m; the rest is still open.
  assert.equal(out.length, 2);
  assert.equal(out[0].end, new Date(T0 + 5 * MIN).toISOString());
  assert.equal(out[1].start, new Date(T0 + 5 * MIN).toISOString());
  assert.equal(out[1].end, new Date(T0 + 10 * MIN).toISOString());
  assert.notEqual(out[0].idempotency_key, out[1].idempotency_key);
});

test('long sample gap closes at last sample, leaving a blank', () => {
  const builder = makeBuilder();
  builder.observe(tab(T0));
  builder.observe(tab(T0 + MIN));
  // Sleep for an hour, wake on the same tab: the hour must not be
  // claimed as tab time.
  const records = builder.observe(tab(T0 + 61 * MIN));
  assert.equal(records.length, 1);
  assert.equal(records[0].end, new Date(T0 + MIN).toISOString());
  const tail = builder.close(T0 + 62 * MIN);
  assert.equal(tail[0].start, new Date(T0 + 61 * MIN).toISOString());
});

test('idle afk is trimmed back to last input', () => {
  const builder = makeBuilder();
  builder.observe(tab(T0));
  for (let i = 1; i <= 4; i++) {
    builder.observe(tab(T0 + i * MIN, {inputActive: false}));
  }
  // At +5m chrome.idle reports idle: boundary backdates to T0.
  const records = builder.observe(
      {atMs: T0 + AFK_MS, kind: 'afk', reason: 'idle'});
  assert.equal(records.length, 0); // Tab interval trimmed to zero.
  // The alarm keeps sampling each minute while afk; the afk interval
  // split-cuts every 5 minutes like any other (server re-merges).
  const afk = [];
  for (let i = 6; i < 20; i++) {
    afk.push(...builder.observe(
        {atMs: T0 + i * MIN, kind: 'afk', reason: 'idle'}));
  }
  afk.push(...builder.observe(tab(T0 + 20 * MIN)));
  assert.ok(afk.length > 1);
  assert.ok(afk.every((record) => record.kind === 'afk'));
  assert.equal(afk[0].app, '');
  assert.equal(afk[0].start, new Date(T0).toISOString());
  assert.equal(afk[afk.length - 1].end,
      new Date(T0 + 20 * MIN).toISOString());
  for (let i = 1; i < afk.length; i++) {
    assert.equal(afk[i].start, afk[i - 1].end); // Contiguous.
  }
  assert.deepEqual(afk[0].meta, {reason: 'idle'});
});

test('idle trim keeps the active part of the tab interval', () => {
  const builder = makeBuilder();
  for (let i = 0; i <= 3; i++) builder.observe(tab(T0 + i * MIN));
  for (let i = 4; i < 8; i++) {
    builder.observe(tab(T0 + i * MIN, {inputActive: false}));
  }
  // Input stops after +3m; idle detected at +8m, trimmed to +3m.
  const records = builder.observe(
      {atMs: T0 + 8 * MIN, kind: 'afk', reason: 'idle'});
  assert.equal(records.length, 1);
  assert.equal(records[0].kind, 'tab');
  assert.equal(records[0].end, new Date(T0 + 3 * MIN).toISOString());
});

test('lock is afk from the lock moment, not trimmed', () => {
  const builder = makeBuilder();
  builder.observe(tab(T0));
  const records = builder.observe(
      {atMs: T0 + 2 * MIN, kind: 'afk', reason: 'lock'});
  assert.equal(records.length, 1);
  assert.equal(records[0].end, new Date(T0 + 2 * MIN).toISOString());
  const afk = builder.close(T0 + 30 * MIN);
  assert.equal(afk[0].kind, 'afk');
  assert.deepEqual(afk[0].meta, {reason: 'lock'});
});

test('afk reason change does not split', () => {
  const builder = makeBuilder();
  builder.observe({atMs: T0, kind: 'afk', reason: 'idle'});
  assert.deepEqual(
      builder.observe({atMs: T0 + MIN, kind: 'afk', reason: 'lock'}), []);
  const afk = builder.close(T0 + 2 * MIN);
  assert.deepEqual(afk[0].meta, {reason: 'idle'});
});

test('audible tab is passive and splits on audible change', () => {
  const builder = makeBuilder();
  for (let i = 0; i < 4; i++) {
    builder.observe(tab(T0 + i * MIN, {audible: true, inputActive: false}));
  }
  const records = builder.observe(tab(T0 + 4 * MIN, {audible: false}));
  assert.equal(records.length, 1);
  assert.equal(records[0].passive, true);
  assert.equal(records[0].input_active, false);
  assert.deepEqual(records[0].meta, {audible: true});
});

test('excluded tabs keep timing only and merge across tabs', () => {
  const builder = makeBuilder({exclude: ['bank', '1password']});
  builder.observe(tab(T0, {
    title: 'My Bank', url: 'https://bank.example/accounts',
  }));
  builder.observe(tab(T0 + MIN, {
    title: 'My Bank', url: 'https://bank.example/accounts',
  }));
  // A different excluded tab: same interval, no record yet.
  assert.deepEqual(builder.observe(tab(T0 + 2 * MIN, {
    title: '1Password', url: 'https://1password.example/',
  })), []);
  builder.observe(tab(T0 + 3 * MIN, {
    title: '1Password', url: 'https://1password.example/',
  }));
  builder.observe(tab(T0 + 4 * MIN, {
    title: '1Password', url: 'https://1password.example/',
  }));
  const records = builder.observe(tab(T0 + 5 * MIN));
  assert.equal(records.length, 1);
  assert.equal(records[0].app, 'excluded');
  assert.equal(records[0].title, '');
  assert.equal(records[0].domain, null);
  assert.equal(records[0].passive, false);
  assert.deepEqual(records[0].meta, {});
  assert.equal(records[0].start, new Date(T0).toISOString());
  assert.equal(records[0].end, new Date(T0 + 5 * MIN).toISOString());
});

test('exclusion added mid-interval still blanks the record', () => {
  const before = makeBuilder();
  for (let i = 0; i < 3; i++) {
    before.observe(tab(T0 + i * MIN, {
      title: 'My Bank', url: 'https://bank.example/',
    }));
  }
  // Options saved with a new pattern; worker restarts the builder
  // from persisted state with the new config.
  const after = IntervalBuilder.restore(
      {device: 'win-home', exclude: ['bank']}, before.snapshot());
  const records = after.observe(tab(T0 + 3 * MIN));
  assert.equal(records.length, 1);
  assert.equal(records[0].app, 'excluded');
  assert.equal(records[0].title, '');
  assert.equal(records[0].domain, null);
});

test('full URL only when enabled, with allow_full_url meta', () => {
  const off = makeBuilder();
  off.observe(tab(T0));
  const [offRecord] = off.close(T0 + MIN);
  assert.equal(offRecord.meta.url, undefined);
  assert.equal(offRecord.domain, 'example.com');

  const on = makeBuilder({allowFullUrl: true});
  on.observe(tab(T0));
  const [onRecord] = on.close(T0 + MIN);
  assert.equal(onRecord.meta.url, 'https://example.com/path?q=1');
  assert.equal(onRecord.meta.allow_full_url, true);
  assert.equal(onRecord.domain, 'example.com');

  // Internal pages never carry a URL, even when enabled.
  const internal = makeBuilder({allowFullUrl: true});
  internal.observe(tab(T0, {title: 'Extensions', url: 'chrome://extensions/'}));
  const [internalRecord] = internal.close(T0 + MIN);
  assert.equal(internalRecord.domain, null);
  assert.equal(internalRecord.meta.url, undefined);
  assert.equal(internalRecord.meta.scheme, 'chrome');
});

test('none closes the interval and records nothing', () => {
  const builder = makeBuilder();
  builder.observe(tab(T0));
  const records = builder.observe({atMs: T0 + 2 * MIN, kind: 'none'});
  assert.equal(records.length, 1);
  assert.equal(records[0].end, new Date(T0 + 2 * MIN).toISOString());
  assert.deepEqual(builder.observe({atMs: T0 + 3 * MIN, kind: 'none'}), []);
  assert.equal(builder.currentSummary(), null);
  // Focus returns later: fresh interval from then, no backdating.
  builder.observe(tab(T0 + 10 * MIN));
  const tail = builder.close(T0 + 11 * MIN);
  assert.equal(tail[0].start, new Date(T0 + 10 * MIN).toISOString());
});

test('zero-length intervals and backwards clock are dropped', () => {
  const builder = makeBuilder();
  builder.observe(tab(T0));
  assert.deepEqual(builder.observe(tab(T0, {
    title: 'Other', url: 'https://other.example/',
  })), []);
  assert.deepEqual(builder.observe(tab(T0 - MIN)), []);
});

test('snapshot/restore survives a service-worker restart', () => {
  const builder = makeBuilder();
  builder.observe(tab(T0));
  builder.observe(tab(T0 + MIN));
  const restored = IntervalBuilder.restore(
      {device: 'win-home'}, JSON.parse(JSON.stringify(builder.snapshot())));
  assert.deepEqual(restored.observe(tab(T0 + 2 * MIN)), []);
  const records = restored.observe({atMs: T0 + 3 * MIN, kind: 'none'});
  assert.equal(records.length, 1);
  assert.equal(records[0].start, new Date(T0).toISOString());
  assert.equal(records[0].end, new Date(T0 + 3 * MIN).toISOString());
  // Malformed state falls back to a fresh builder.
  const fresh = IntervalBuilder.restore({device: 'win-home'}, {bogus: 1});
  assert.equal(fresh.currentSummary(), null);
  assert.deepEqual(fresh.observe(tab(T0)), []);
});

test('currentSummary carries no title and blanks excluded', () => {
  const builder = makeBuilder({exclude: ['bank']});
  builder.observe(tab(T0));
  assert.deepEqual(builder.currentSummary(), {
    kind: 'tab', app: 'Browser', domain: 'example.com', startMs: T0,
  });
  builder.observe(tab(T0 + MIN, {
    title: 'Bank', url: 'https://bank.example/',
  }));
  assert.deepEqual(builder.currentSummary(), {
    kind: 'tab', app: 'excluded', domain: null, startMs: T0 + MIN,
  });
});

test('queue cap drops oldest and reports the count', () => {
  const queue = [{n: 1}, {n: 2}, {n: 3}];
  const {queue: next, dropped} = enqueueRecords(queue, [{n: 4}], 3);
  assert.deepEqual(next, [{n: 2}, {n: 3}, {n: 4}]);
  assert.equal(dropped, 1);
  assert.deepEqual(queue, [{n: 1}, {n: 2}, {n: 3}]); // Not mutated.
  const small = enqueueRecords([], [{n: 1}]);
  assert.equal(small.dropped, 0);
  assert.ok(MAX_QUEUE_RECORDS >= 1000);
});

test('partitionQueueByDevice separates a previous device backlog', () => {
  const queue = [{device: 'win-home'}, {device: 'win-laptop'},
    {device: 'win-home'}];
  const {sendable, mismatched} =
      partitionQueueByDevice(queue, 'win-home');
  assert.equal(sendable.length, 2);
  assert.equal(mismatched, 1);
});

test('backoff doubles from 1m to a 30m cap', () => {
  assert.equal(backoffDelayMs(0), MIN);
  assert.equal(backoffDelayMs(1), 2 * MIN);
  assert.equal(backoffDelayMs(4), 16 * MIN);
  assert.equal(backoffDelayMs(5), 30 * MIN);
  assert.equal(backoffDelayMs(99), 30 * MIN);
  assert.equal(backoffDelayMs(-1), MIN);
});

test('shouldFlush: interval, threshold, backoff, force', () => {
  const base = {queueLength: 1, nowMs: T0, lastAttemptMs: T0,
    nextRetryAtMs: 0};
  assert.equal(shouldFlush({...base, queueLength: 0, force: true}), false);
  assert.equal(shouldFlush(base), false); // Just attempted.
  assert.equal(shouldFlush({...base, nowMs: T0 + 5 * MIN}), true);
  assert.equal(shouldFlush({...base, queueLength: 50}), true);
  assert.equal(shouldFlush({...base, lastAttemptMs: null}), true);
  // Backoff blocks scheduled flushes but not a forced one (options
  // saved / Send now after fixing a token).
  const backingOff = {...base, nowMs: T0 + 10 * MIN,
    nextRetryAtMs: T0 + 20 * MIN};
  assert.equal(shouldFlush(backingOff), false);
  assert.equal(shouldFlush({...backingOff, force: true}), true);
});

test('shouldHeartbeat: 15m cadence, force, first run', () => {
  assert.equal(shouldHeartbeat({nowMs: T0, lastAttemptMs: null}), true);
  assert.equal(shouldHeartbeat({nowMs: T0, lastAttemptMs: T0}), false);
  assert.equal(
      shouldHeartbeat({nowMs: T0 + 15 * MIN, lastAttemptMs: T0}), true);
  assert.equal(shouldHeartbeat(
      {nowMs: T0, lastAttemptMs: T0, force: true}), true);
});

test('validateOptions normalizes and reports problems', () => {
  const ok = validateOptions({
    device: ' win-home ', token: ' secret ',
    endpoint: 'https://activity.example.workers.dev/',
    exclude: [' Bank ', 'bank'], allowFullUrl: true,
  });
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.options.device, 'win-home');
  assert.equal(ok.options.token, 'secret');
  assert.equal(ok.options.endpoint,
      'https://activity.example.workers.dev');
  assert.deepEqual(ok.options.exclude, ['bank']);
  assert.equal(ok.options.allowFullUrl, true);

  const empty = validateOptions({});
  assert.equal(empty.options.endpoint,
      'https://activity.example.workers.dev');
  assert.equal(empty.errors.length, 2); // Device + token.

  const badEndpoint = validateOptions({
    device: 'win-home', token: 'x', endpoint: 'http://evil.example',
  });
  assert.equal(badEndpoint.errors.length, 1);
  const localhost = validateOptions({
    device: 'win-home', token: 'x', endpoint: 'http://localhost:8787',
  });
  assert.deepEqual(localhost.errors, []);
});

test('hostPermissionPattern requests only the endpoint origin', () => {
  assert.equal(hostPermissionPattern('https://activity.example.com'),
      'https://activity.example.com/*');
  assert.equal(hostPermissionPattern('http://localhost:8787'),
      'http://localhost/*');
  assert.equal(hostPermissionPattern('ftp://example.com'), null);
  assert.equal(hostPermissionPattern('not a url'), null);
});

test('validateOptions enabled defaults on, explicit false stops', () => {
  assert.equal(validateOptions({}).options.enabled, true);
  assert.equal(validateOptions({enabled: false}).options.enabled, false);
});

test('incognito records presence only, never content', () => {
  const b = makeBuilder();
  const inc = (atMs) => ({atMs, kind: 'incognito', inputActive: true,
    title: 'Secret Page', url: 'https://secret.example/x'});
  assert.deepEqual(b.observe(tab(T0)), []);
  const out = b.observe(inc(T0 + 1 * MIN));
  assert.equal(out.length, 1);
  assert.equal(out[0].app, 'Browser');
  // Same incognito window keeps merging; nothing splits on content.
  assert.deepEqual(b.observe(inc(T0 + 2 * MIN)), []);
  const closed = b.close(T0 + 12 * MIN);
  assert.equal(closed.length, 1);
  assert.equal(closed[0].app, 'Incognito');
  assert.equal(closed[0].title, '');
  assert.equal(closed[0].domain, null);
  assert.deepEqual(closed[0].meta, {incognito: true});
  assert.equal(JSON.stringify(closed).includes('secret'), false);
  assert.equal(JSON.stringify(closed).includes('Secret'), false);
});

test('incognito summary shows no domain and survives restore', () => {
  const b = makeBuilder();
  b.observe({atMs: T0, kind: 'incognito', inputActive: true});
  assert.deepEqual(b.currentSummary(),
      {kind: 'tab', app: 'Incognito', domain: null, startMs: T0});
  const restored = IntervalBuilder.restore({device: 'win-home'},
      JSON.parse(JSON.stringify(b.snapshot())));
  const closed = restored.close(T0 + 5 * MIN);
  assert.equal(closed[0].app, 'Incognito');
  assert.equal(closed[0].domain, null);
});
