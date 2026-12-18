// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Activity-logging browser extension — background service worker
 * (DESIGN.md sections 5, 9, 11 step 5; one Chromium MV3 codebase for Edge and
 * Chrome).
 *
 * What it does: samples the active tab of the focused window on tab
 * activation/update, window focus change, idle-state change, and a
 * 1-minute chrome.alarms tick; turns samples into interval records
 * with the pure IntervalBuilder (logic.js); queues records in
 * chrome.storage.local; batch-POSTs them to {endpoint}/ingest every
 * ~5 minutes (sooner at the queue threshold); and POSTs
 * {endpoint}/heartbeat every 15 minutes while the browser runs
 * (dead-man switch, section 14-2).
 *
 * MV3 constraints that shape this file:
 *   - The service worker is killed after ~30s idle, so ALL state
 *     (options, open interval, queue, send status) lives in
 *     chrome.storage.local and is re-read on every wake. Nothing
 *     important is kept in module variables.
 *   - chrome.alarms cannot fire more often than once per minute in a
 *     packed/unpacked release build, so the periodic sample is 1
 *     minute even though the design says 30-60s (section 5). Tab and
 *     focus events still sample immediately, so tab switches are
 *     timed precisely; only the "still on the same tab" confirmation
 *     (and idle detection) is minute-granular.
 *   - No content scripts: page contents are never read (section 9).
 *     Only tab title/URL/audible from the tabs API.
 *   - Incognito uses spanning mode: a focused incognito/private
 *     window records only that it was used (app:"Incognito", time
 *     interval), never title/domain/URL from inside it. This works
 *     only when the user allows the extension in incognito in the
 *     browser's extension settings; otherwise private windows stay
 *     invisible, as before.
 *
 * Failure policy mirrors the PC agents: records leave the queue only
 * on a 2xx response; any failure (including 4xx, e.g. a wrong token)
 * keeps the queue and retries with backoff, so fixing the options
 * lets the backlog drain instead of silently discarding observed
 * time. The server's idempotency_key uniqueness makes re-sending an
 * already-accepted batch harmless.
 */

import {
  ACTIVE_MS, AFK_MS, BATCH_SIZE, IntervalBuilder, backoffDelayMs,
  enqueueRecords, hostPermissionPattern, partitionQueueByDevice,
  shouldFlush, shouldHeartbeat, validateOptions,
} from './logic.js';

const OPTIONS_KEY = 'options';
const RUNTIME_KEY = 'runtime';
const SAMPLE_ALARM = 'sample';
const SAMPLE_PERIOD_MINUTES = 1;
const REQUEST_TIMEOUT_MS = 30_000;
// Bound one flush wake-up; a larger backlog drains over the next
// alarm ticks (queue threshold keeps shouldFlush true).
const MAX_BATCHES_PER_FLUSH = 4;

/**
 * Fresh runtime state (queue + builder + send status), as persisted
 * under RUNTIME_KEY in chrome.storage.local.
 * @return {!Object}
 */
function defaultRuntime() {
  return {
    builderState: null,
    queue: [],
    droppedCount: 0,
    failures: 0,
    nextRetryAtMs: 0,
    lastFlushAttemptMs: null,
    lastSendAtMs: null,
    lastSendError: null,
    lastHeartbeatAttemptMs: null,
    lastHeartbeatAtMs: null,
    lastHeartbeatError: null,
    lastSampleAtMs: null,
    current: null,
  };
}

// All event handlers funnel through this chain so concurrent wakes
// (alarm + tab switch + idle change) cannot interleave their
// read-modify-write cycles on storage.
let chain = Promise.resolve();

/**
 * Runs task after previously scheduled tasks, logging failures
 * instead of letting them kill the chain.
 * @param {function(): !Promise<void>} task
 * @return {!Promise<void>} Resolves when this task has run.
 */
function schedule(task) {
  chain = chain.then(task).catch((error) => {
    console.error('activity-log:', error);
  });
  return chain;
}

/**
 * Loads options + runtime from storage, normalized with defaults.
 * @return {!Promise<{options: !Object, runtime: !Object}>}
 */
async function loadState() {
  const stored = await chrome.storage.local.get(
      [OPTIONS_KEY, RUNTIME_KEY]);
  const {options} = validateOptions(stored[OPTIONS_KEY] || {});
  const runtime = {...defaultRuntime(), ...(stored[RUNTIME_KEY] || {})};
  if (!Array.isArray(runtime.queue)) runtime.queue = [];
  return {options, runtime};
}

/**
 * Persists runtime state.
 * @param {!Object} runtime
 * @return {!Promise<void>}
 */
async function saveRuntime(runtime) {
  await chrome.storage.local.set({[RUNTIME_KEY]: runtime});
}

/**
 * chrome.idle.queryState in promise form. The callback form is used
 * because promise support for the idle API has lagged other MV3 APIs
 * in some Chromium versions; the callback form works everywhere.
 * @param {number} seconds Idle threshold to test against.
 * @return {!Promise<string>} 'active' | 'idle' | 'locked'.
 */
function queryIdleState(seconds) {
  return new Promise((resolve) => {
    chrome.idle.queryState(seconds, resolve);
  });
}

/**
 * Reads one sample of the current browsing state for the builder.
 * Locked/idle are system-wide (chrome.idle), so afk is reported even
 * when the browser is unfocused; an audible focused tab stays a tab
 * sample during idle (passive playback, section 7). A focused
 * incognito window is 'incognito' (presence only; its tabs are never
 * read). No focused normal window or no active tab is 'none'.
 * @return {!Promise<!Object>} Sample for IntervalBuilder.observe().
 */
async function readSample() {
  const atMs = Date.now();
  const idleState = await queryIdleState(AFK_MS / 1000);
  if (idleState === 'locked') {
    return {atMs, kind: 'afk', reason: 'lock'};
  }
  const focusedWindow = await chrome.windows.getLastFocused();
  if (!focusedWindow || !focusedWindow.focused ||
      focusedWindow.type !== 'normal') {
    // Idle with no focused browser window: still system afk, which
    // is worth recording as a known blank when this extension is the
    // only source on the machine.
    if (idleState === 'idle') return {atMs, kind: 'afk', reason: 'idle'};
    return {atMs, kind: 'none'};
  }
  if (focusedWindow.incognito) {
    if (idleState === 'idle') return {atMs, kind: 'afk', reason: 'idle'};
    const activeState = await queryIdleState(ACTIVE_MS / 1000);
    return {
      atMs,
      kind: 'incognito',
      inputActive: activeState === 'active',
    };
  }
  const tabs = await chrome.tabs.query(
      {active: true, windowId: focusedWindow.id});
  const tab = tabs[0];
  if (tab && tab.incognito) {
    if (idleState === 'idle') return {atMs, kind: 'afk', reason: 'idle'};
    const activeState = await queryIdleState(ACTIVE_MS / 1000);
    return {
      atMs,
      kind: 'incognito',
      inputActive: activeState === 'active',
    };
  }
  if (!tab || !tab.url) {
    if (idleState === 'idle') return {atMs, kind: 'afk', reason: 'idle'};
    return {atMs, kind: 'none'};
  }
  if (idleState === 'idle' && !tab.audible) {
    return {atMs, kind: 'afk', reason: 'idle'};
  }
  const activeState = await queryIdleState(ACTIVE_MS / 1000);
  return {
    atMs,
    kind: 'tab',
    title: tab.title || '',
    url: tab.url,
    audible: tab.audible === true,
    inputActive: activeState === 'active',
  };
}

/**
 * POSTs JSON with the device write token. The token is only ever in
 * the Authorization header — never in logs or error messages.
 * @param {string} url
 * @param {string} token
 * @param {!Object} body
 * @return {!Promise<void>} Resolves on 2xx, rejects otherwise with a
 *     message safe to show on the options page.
 */
async function postJson(url, token, body) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'authorization': 'Bearer ' + token,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (error) {
    throw new Error('network error: ' +
        (error && error.message ? error.message : String(error)));
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) {
    const snippet = (await response.text().catch(() => ''))
        .slice(0, 200).trim();
    throw new Error('HTTP ' + response.status +
        (snippet ? ': ' + snippet : ''));
  }
}

/**
 * Sends queued records in batches until the queue is empty, a send
 * fails, or the per-wake batch bound is hit. Mutates and persists
 * runtime; a batch leaves the queue only after a 2xx response.
 * @param {!Object} options
 * @param {!Object} runtime
 * @return {!Promise<void>}
 */
async function flushQueue(options, runtime) {
  const {sendable, mismatched} = partitionQueueByDevice(
      runtime.queue, options.device);
  if (mismatched > 0) {
    runtime.queue = sendable;
    runtime.droppedCount += mismatched;
    runtime.lastSendError = 'dropped ' + mismatched +
        ' queued record(s) from a previous device id';
    console.warn('activity-log: ' + runtime.lastSendError);
    await saveRuntime(runtime);
  }
  for (let batch = 0; batch < MAX_BATCHES_PER_FLUSH; batch++) {
    if (runtime.queue.length === 0) return;
    const records = runtime.queue.slice(0, BATCH_SIZE);
    runtime.lastFlushAttemptMs = Date.now();
    try {
      await postJson(options.endpoint + '/ingest', options.token, {
        device: options.device,
        sent_at: new Date().toISOString(),
        records,
      });
    } catch (error) {
      runtime.failures += 1;
      runtime.nextRetryAtMs = Date.now() +
          backoffDelayMs(runtime.failures - 1);
      runtime.lastSendError = error.message;
      await saveRuntime(runtime);
      return;
    }
    runtime.queue = runtime.queue.slice(records.length);
    runtime.failures = 0;
    runtime.nextRetryAtMs = 0;
    runtime.lastSendAtMs = Date.now();
    runtime.lastSendError = null;
    await saveRuntime(runtime);
  }
}

/**
 * Sends one heartbeat ping. Failure is recorded for the options page
 * and otherwise ignored: the next scheduled ping is the retry.
 * @param {!Object} options
 * @param {!Object} runtime
 * @return {!Promise<void>}
 */
async function sendHeartbeat(options, runtime) {
  runtime.lastHeartbeatAttemptMs = Date.now();
  try {
    await postJson(options.endpoint + '/heartbeat', options.token, {
      device: options.device,
      sent_at: new Date().toISOString(),
    });
    runtime.lastHeartbeatAtMs = Date.now();
    runtime.lastHeartbeatError = null;
  } catch (error) {
    runtime.lastHeartbeatError = error.message;
  }
  await saveRuntime(runtime);
}

/**
 * One wake-up cycle: sample, queue any completed records, then
 * heartbeat / flush if due. Does nothing until device id and token
 * are set on the options page (records without a device would be
 * rejected by the Worker anyway; the time before setup stays an
 * honest blank).
 * @param {{forceFlush: (boolean|undefined),
 *     forceHeartbeat: (boolean|undefined)}=} args
 * @return {!Promise<void>}
 */
async function cycle(args = {}) {
  const {options, runtime} = await loadState();
  if (!options.enabled || !options.device || !options.token) {
    runtime.current = null;
    await saveRuntime(runtime);
    return;
  }
  const builder = IntervalBuilder.restore({
    device: options.device,
    exclude: options.exclude,
    allowFullUrl: options.allowFullUrl,
  }, runtime.builderState);
  const sample = await readSample();
  const records = builder.observe(sample);
  runtime.builderState = builder.snapshot();
  runtime.lastSampleAtMs = sample.atMs;
  runtime.current = builder.currentSummary();
  if (records.length > 0) {
    const enqueued = enqueueRecords(runtime.queue, records);
    runtime.queue = enqueued.queue;
    runtime.droppedCount += enqueued.dropped;
    if (enqueued.dropped > 0) {
      console.warn('activity-log: queue cap reached, dropped ' +
          enqueued.dropped + ' oldest record(s); total dropped ' +
          runtime.droppedCount);
    }
  }
  // Queue is durable before any network attempt.
  await saveRuntime(runtime);

  // The endpoint's host permission is granted from the options page.
  // Without it fetch would fail with an opaque network error, so say
  // what to do instead and keep the queue for when it is granted.
  const pattern = hostPermissionPattern(options.endpoint);
  if (!(await chrome.permissions.contains({origins: [pattern]}))) {
    const message = 'no permission to send to ' + pattern +
        '; open the options page and press Save';
    runtime.lastSendError = message;
    runtime.lastHeartbeatError = message;
    await saveRuntime(runtime);
    return;
  }

  const nowMs = Date.now();
  if (shouldHeartbeat({
    nowMs,
    lastAttemptMs: runtime.lastHeartbeatAttemptMs,
    force: args.forceHeartbeat,
  })) {
    await sendHeartbeat(options, runtime);
  }
  if (shouldFlush({
    queueLength: runtime.queue.length,
    nowMs: Date.now(),
    lastAttemptMs: runtime.lastFlushAttemptMs,
    nextRetryAtMs: runtime.nextRetryAtMs,
    force: args.forceFlush,
  })) {
    await flushQueue(options, runtime);
  }
}

/**
 * Creates the 1-minute sample alarm if it does not exist. Checked on
 * every worker start; creating an existing alarm would reset its
 * period, so existence is checked first.
 * @return {!Promise<void>}
 */
async function ensureAlarm() {
  const existing = await chrome.alarms.get(SAMPLE_ALARM);
  if (!existing) {
    await chrome.alarms.create(SAMPLE_ALARM, {
      periodInMinutes: SAMPLE_PERIOD_MINUTES,
    });
  }
}

// Fire idle.onStateChanged at the 5-minute AFK threshold so lock and
// idle transitions are sampled as they happen, not at the next alarm.
chrome.idle.setDetectionInterval(AFK_MS / 1000);
void ensureAlarm();

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === SAMPLE_ALARM) return schedule(() => cycle());
});

chrome.tabs.onActivated.addListener(() => schedule(() => cycle()));

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  // Only changes that can alter the record identity, on the active
  // tab; cycle() re-reads the focused window, so background-tab and
  // unfocused-window updates are harmless no-ops beyond the sample.
  if (!tab.active) return;
  if (changeInfo.title === undefined && changeInfo.url === undefined &&
      changeInfo.audible === undefined &&
      changeInfo.status !== 'complete') {
    return;
  }
  return schedule(() => cycle());
});

chrome.tabs.onRemoved.addListener(() => schedule(() => cycle()));

chrome.windows.onFocusChanged.addListener(
    () => schedule(() => cycle()));

chrome.idle.onStateChanged.addListener(() => schedule(() => cycle()));

chrome.runtime.onInstalled.addListener(() => {
  void ensureAlarm();
  return schedule(() => cycle({forceFlush: true, forceHeartbeat: true}));
});

chrome.runtime.onStartup.addListener(() => {
  void ensureAlarm();
  return schedule(() => cycle({forceFlush: true, forceHeartbeat: true}));
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || (message.type !== 'options-saved' &&
      message.type !== 'send-now')) {
    return;
  }
  // Options saved / explicit send: sample with the new settings,
  // prove liveness, and drain the queue (e.g. after fixing a token).
  schedule(() => cycle({forceFlush: true, forceHeartbeat: true}))
      .then(() => sendResponse({ok: true}));
  return true; // Keep the message channel open for sendResponse.
});
