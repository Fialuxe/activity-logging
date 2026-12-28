// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Lets the phone into the one Google Doc its owner picks.
 *
 *   POST /doc/connect {device, port, challenge} -> {url, state}
 *   POST /doc/grant   {device, state, code, file, verifier} -> {grant}
 *   POST /doc/token   {device, grant} -> {file, token, expires_in}
 *
 * The phone opens url in its browser. Google sends the browser back to the
 * app itself, at 127.0.0.1:port: the way for clients of type "Desktop",
 * which need no redirect URI set up.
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
const CONNECT_MS = 15 * 60_000;

/** A request that cannot be served, with the status the phone is told. */
export class DocError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** The calendar's client, unless documents were given one of their own. */
const clientOf = (env) => env.DOCS_CLIENT_ID && env.DOCS_CLIENT_SECRET ?
  {id: env.DOCS_CLIENT_ID, secret: env.DOCS_CLIENT_SECRET} :
  {id: env.GOOGLE_CLIENT_ID, secret: env.GOOGLE_CLIENT_SECRET};

async function sealingKey(env) {
  const bytes = (s) => new TextEncoder().encode(s);
  const secret = await crypto.subtle.importKey(
      'raw', bytes(clientOf(env).secret), 'HKDF', false, ['deriveKey']);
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
export async function connectUrl(env, {device, port, challenge}, nowMs) {
  const client = clientOf(env);
  if (!client.id || !client.secret) {
    throw new DocError(503, 'Google is not set up');
  }
  if (!Number.isInteger(port) || port < 1024 || port > 65535 ||
      typeof challenge !== 'string' || !/^[\w-]{43}$/.test(challenge)) {
    throw new DocError(400, 'port and challenge are required');
  }
  const state = await seal(env, 'state',
      {device, port, until: nowMs + CONNECT_MS});
  const params = new URLSearchParams({
    client_id: client.id,
    redirect_uri: redirectTo(port),
    response_type: 'code',
    scope: SCOPE,
    access_type: 'offline',
    prompt: 'consent',
    trigger_onepick: 'true',
    mimetypes: 'application/vnd.google-apps.document',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state,
  });
  return {url: `${AUTH_URL}?${params}`, state};
}

const redirectTo = (port) => `http://127.0.0.1:${port}/doc`;

/** Turns what Google told the app into a lasting, sealed permission. */
export async function makeGrant(env, body, nowMs, fetchFn = fetch) {
  const {device, code, file, verifier} = body;
  const state = typeof body.state === 'string' ?
      await unseal(env, 'state', body.state) : null;
  if (!state || state.device !== device || state.until < nowMs) {
    throw new DocError(410, 'asked too long ago');
  }
  if (typeof code !== 'string' || typeof verifier !== 'string' ||
      typeof file !== 'string' || !/^[\w-]{20,}$/.test(file)) {
    throw new DocError(400, 'code, file and verifier are required');
  }
  const token = await exchange(env, {grant_type: 'authorization_code', code,
    code_verifier: verifier, redirect_uri: redirectTo(state.port)}, fetchFn);
  if (!token.refresh_token) throw new DocError(502, 'no refresh token');
  return seal(env, 'grant', {device, file, refresh: token.refresh_token});
}

async function exchange(env, params, fetchFn) {
  const response = await fetchFn(TOKEN_URL, {
    method: 'POST',
    headers: {'content-type': 'application/x-www-form-urlencoded'},
    body: new URLSearchParams({client_id: clientOf(env).id,
      client_secret: clientOf(env).secret, ...params}).toString(),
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
