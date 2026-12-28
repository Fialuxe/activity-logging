// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Lets the phone into the one Google Doc its owner picks.
 *
 *   POST /doc/connect  {device, nonce}  -> {url} to open in a browser
 *   GET  /doc/callback Google comes back here -> a page leading to the app
 *   POST /doc/token    {device, grant}  -> {file, token, expires_in}
 *
 * The phone then reads and writes the document at Google itself; its text
 * never passes through here. This Worker is needed only because it holds
 * the client secret. The permission covers that one file (drive.file) and
 * is not stored: the phone keeps it as `grant`, encrypted so that only
 * this Worker can use it, and only for the device it was made for.
 */

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const APP_LINK = 'io.github.fialuxe.activitylog:/doc';
const CONNECT_MS = 15 * 60_000;

/** A request that cannot be served, with the status the phone is told. */
export class DocError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function sealingKey(env) {
  const bytes = (s) => new TextEncoder().encode(s);
  const secret = await crypto.subtle.importKey(
      'raw', bytes(env.GOOGLE_CLIENT_SECRET), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
      {name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(),
        info: bytes('activity-log doc grant')},
      secret, {name: 'AES-GCM', length: 256}, false, ['encrypt', 'decrypt']);
}

/** Encrypts a small object; `use` keeps one kind from passing as another. */
export async function seal(env, use, value) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = new Uint8Array(await crypto.subtle.encrypt(
      {name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(use)},
      await sealingKey(env), new TextEncoder().encode(JSON.stringify(value))));
  return btoa(String.fromCharCode(...iv, ...data))
      .replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

/** The object behind seal(), or null when it was not made here. */
export async function unseal(env, use, text) {
  try {
    const bytes = Uint8Array.from(
        atob(text.replaceAll('-', '+').replaceAll('_', '/')),
        (c) => c.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt(
        {name: 'AES-GCM', iv: bytes.slice(0, 12),
          additionalData: new TextEncoder().encode(use)},
        await sealingKey(env), bytes.slice(12))));
  } catch {
    return null;
  }
}

/** Where to send the owner to pick the document and allow it. */
export async function connectUrl(env, origin, device, nonce, nowMs) {
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) {
    throw new DocError(503, 'Google is not set up');
  }
  if (typeof nonce !== 'string' || !/^[\w-]{16,64}$/.test(nonce)) {
    throw new DocError(400, 'nonce is required');
  }
  const params = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: origin + '/doc/callback',
    response_type: 'code',
    scope: SCOPE,
    access_type: 'offline',
    prompt: 'consent',
    trigger_onepick: 'true',
    mimetypes: 'application/vnd.google-apps.document',
    state: await seal(env, 'state', {device, nonce, until: nowMs + CONNECT_MS}),
  });
  return `${AUTH_URL}?${params}`;
}

/** Google sent the owner back. Returns the link that opens the app. */
export async function finishConnect(env, url, nowMs, fetchFn = fetch) {
  const state = await unseal(env, 'state', url.searchParams.get('state') || '');
  if (!state || state.until < nowMs) {
    throw new DocError(400, '時間が経ちすぎました。アプリからもう一度つないでください。');
  }
  const code = url.searchParams.get('code');
  if (!code) throw new DocError(400, '許可されませんでした。アプリからもう一度つなげます。');
  const file = (url.searchParams.get('picked_file_ids') || '').split(',')[0];
  if (!/^[\w-]{20,}$/.test(file)) {
    throw new DocError(400, 'ドキュメントが選ばれませんでした。アプリからもう一度つなげます。');
  }
  const token = await exchange(env, {grant_type: 'authorization_code', code,
    redirect_uri: url.origin + '/doc/callback'}, fetchFn);
  if (!token.refresh_token) {
    throw new DocError(502, 'Googleから続けて使うための許可が届きませんでした。');
  }
  const grant = await seal(env, 'grant',
      {device: state.device, file, refresh: token.refresh_token});
  return `${APP_LINK}?${new URLSearchParams({nonce: state.nonce, grant})}`;
}

async function exchange(env, params, fetchFn) {
  const response = await fetchFn(TOKEN_URL, {
    method: 'POST',
    headers: {'content-type': 'application/x-www-form-urlencoded'},
    body: new URLSearchParams({client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET, ...params}).toString(),
  });
  if (!response.ok) {
    // 400 is invalid_grant: withdrawn, or unused for half a year.
    throw new DocError(response.status === 400 ? 410 : 502,
        'Google sign-in failed: HTTP ' + response.status);
  }
  return response.json();
}

/** A token for the picked document, good for about an hour. */
export async function docToken(env, device, sealed, fetchFn = fetch) {
  const grant = typeof sealed === 'string' ?
      await unseal(env, 'grant', sealed) : null;
  if (!grant || grant.device !== device) {
    throw new DocError(410, 'not connected');
  }
  const token = await exchange(env,
      {grant_type: 'refresh_token', refresh_token: grant.refresh}, fetchFn);
  return {file: grant.file, token: token.access_token,
    expires_in: token.expires_in ?? 0};
}

/** What the browser shows on the way back to the app. */
export function returnPage(text, link = null) {
  const escape = (s) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
  return new Response(
      '<!doctype html><html lang="ja"><meta charset="utf-8">' +
      '<meta name="viewport" content="width=device-width">' +
      (link ? `<meta http-equiv="refresh" content="0;url=${escape(link)}">` :
          '') +
      '<title>活動ログ</title><style>body{font:17px/1.7 sans-serif;' +
      'margin:20vh auto 0;max-width:20em;padding:0 20px;color-scheme:' +
      'light dark}a{display:block;margin-top:24px;padding:14px;' +
      'text-align:center;border-radius:24px;background:#14181d;color:#fff;' +
      'text-decoration:none}</style>' +
      `<p>${escape(text)}</p>` +
      (link ? `<a href="${escape(link)}">アプリに戻る</a>` : ''),
      {status: link ? 200 : 400, headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
        'content-security-policy':
            "default-src 'none'; style-src 'unsafe-inline'",
      }});
}
