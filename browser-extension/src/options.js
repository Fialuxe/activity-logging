// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Options page for the activity-logging browser extension.
 *
 * Settings are stored under 'options' in chrome.storage.local (the
 * write token included: it is write-only for this one device,
 * DESIGN.md section 9, and never leaves the browser profile except
 * as the Authorization header to the configured endpoint). The
 * status section reads the 'runtime' state the background worker
 * maintains and updates live via storage.onChanged. All rendering
 * uses textContent; no stored value is ever injected as HTML.
 */

import {
  DEFAULT_ENDPOINT, hostPermissionPattern, parseExclusionText,
  validateOptions,
} from './logic.js';

const OPTIONS_KEY = 'options';
const RUNTIME_KEY = 'runtime';

/**
 * Element lookup by id.
 * @param {string} id
 * @return {!HTMLElement}
 */
function el(id) {
  return document.getElementById(id);
}

/**
 * Formats an epoch-ms time for the status line, or 'never'.
 * @param {?number} ms
 * @return {string}
 */
function formatTime(ms) {
  if (!ms) return 'never';
  return new Date(ms).toLocaleString();
}

/**
 * Shows a message under the buttons.
 * @param {string} text
 * @param {boolean=} isError
 */
function showMessage(text, isError = false) {
  const message = el('message');
  message.textContent = text;
  message.className = isError ? 'error' : '';
}

/**
 * Renders the status section from runtime state.
 * @param {?Object} runtime
 * @param {!Object} options Normalized options.
 */
function renderStatus(runtime, options) {
  const current = el('status-current');
  if (!options.enabled) {
    current.textContent = 'paused (recording disabled)';
  } else if (!options.device || !options.token) {
    current.textContent = 'not configured (device id / token missing)';
  } else if (!runtime || !runtime.current) {
    current.textContent = options.device +
        ': no focused browser window';
  } else if (runtime.current.kind === 'afk') {
    current.textContent = options.device + ': afk since ' +
        formatTime(runtime.current.startMs);
  } else if (runtime.current.app === 'excluded') {
    current.textContent = options.device + ': excluded tab since ' +
        formatTime(runtime.current.startMs);
  } else {
    current.textContent = options.device + ': ' +
        (runtime.current.domain || '(internal page)') + ' since ' +
        formatTime(runtime.current.startMs);
  }
  el('status-queue').textContent =
      String(runtime && Array.isArray(runtime.queue) ?
          runtime.queue.length : 0);
  el('status-dropped').textContent =
      String((runtime && runtime.droppedCount) || 0);
  el('status-send').textContent =
      formatTime(runtime && runtime.lastSendAtMs) +
      (runtime && runtime.lastSendError ?
          ' — last error: ' + runtime.lastSendError : '');
  el('status-heartbeat').textContent =
      formatTime(runtime && runtime.lastHeartbeatAtMs) +
      (runtime && runtime.lastHeartbeatError ?
          ' — last error: ' + runtime.lastHeartbeatError : '');
}

/**
 * Loads stored options into the form and renders status.
 * @return {!Promise<void>}
 */
async function load() {
  const stored = await chrome.storage.local.get(
      [OPTIONS_KEY, RUNTIME_KEY]);
  const {options} = validateOptions(stored[OPTIONS_KEY] || {});
  el('device').value = options.device;
  el('token').value = options.token;
  el('endpoint').value = options.endpoint || DEFAULT_ENDPOINT;
  el('exclude').value = options.exclude.join('\n');
  el('allow-full-url').checked = options.allowFullUrl;
  el('enabled').checked = options.enabled;
  renderStatus(stored[RUNTIME_KEY] || null, options);
}

/**
 * Revokes host permissions for endpoints no longer in use, so the
 * extension only ever holds access to the one configured origin.
 * @param {string} keepPattern Pattern for the current endpoint.
 * @return {!Promise<void>}
 */
async function revokeOtherOrigins(keepPattern) {
  const granted = await chrome.permissions.getAll();
  const stale = (granted.origins || [])
      .filter((origin) => origin !== keepPattern);
  if (stale.length > 0) {
    await chrome.permissions.remove({origins: stale});
  }
}

/**
 * Saves the form, then wakes the background worker to sample with
 * the new settings, heartbeat, and drain the queue. Must be called
 * directly from the click handler: chrome.permissions.request() is
 * only allowed during a user gesture, so it runs before any await.
 * @return {!Promise<void>}
 */
async function save() {
  const {options, errors} = validateOptions({
    device: el('device').value,
    token: el('token').value,
    endpoint: el('endpoint').value,
    exclude: parseExclusionText(el('exclude').value),
    allowFullUrl: el('allow-full-url').checked,
    enabled: el('enabled').checked,
  });
  if (errors.length > 0) {
    showMessage('Not saved: ' + errors.join('; ') + '.', true);
    return;
  }
  const pattern = hostPermissionPattern(options.endpoint);
  const granted = await chrome.permissions.request({origins: [pattern]})
      .catch(() => false);
  if (!granted) {
    showMessage('Not saved: permission to send to ' + pattern +
        ' was not granted.', true);
    return;
  }
  await revokeOtherOrigins(pattern);
  await chrome.storage.local.set({[OPTIONS_KEY]: options});
  el('exclude').value = options.exclude.join('\n');
  showMessage('Saved. Sending heartbeat and queued records…');
  await chrome.runtime.sendMessage({type: 'options-saved'})
      .catch(() => null);
  showMessage('Saved.');
  await load();
}

/**
 * Asks the background worker to sample, heartbeat, and flush now.
 * @return {!Promise<void>}
 */
async function sendNow() {
  showMessage('Sending…');
  await chrome.runtime.sendMessage({type: 'send-now'}).catch(() => null);
  showMessage('Done — see status below.');
  await load();
}

el('save').addEventListener('click', () => void save());
el('send-now').addEventListener('click', () => void sendNow());

// Keep the status line live while the page is open. Only the status
// is re-rendered: reloading the form here would clobber whatever the
// user is currently typing when the worker writes runtime state.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes[RUNTIME_KEY]) return;
  void (async () => {
    const stored = await chrome.storage.local.get(
        [OPTIONS_KEY, RUNTIME_KEY]);
    const {options} = validateOptions(stored[OPTIONS_KEY] || {});
    renderStatus(stored[RUNTIME_KEY] || null, options);
  })();
});

void load();
