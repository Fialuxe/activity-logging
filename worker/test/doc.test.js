// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

/** @fileoverview Tests for doc.js and the /doc/ routes. */

import assert from 'node:assert/strict';
import {test} from 'node:test';

import {connectUrl, seal, unseal} from '../doc.js';
import {handleDoc} from '../index.js';

const env = {
  GOOGLE_CLIENT_ID: 'client', GOOGLE_CLIENT_SECRET: 'secret',
  DEVICE_TOKENS: '{"android":"phone-token","mac-home":"mac-token"}',
};
const CHALLENGE = 'c'.repeat(43);
const FILE = 'f'.repeat(44);
const never = () => assert.fail('asked Google');

function post(path, body, token = 'phone-token', fetchFn = never) {
  const url = new URL('https://log.example.com' + path);
  return handleDoc(new Request(url, {method: 'POST',
    headers: {authorization: 'Bearer ' + token},
    body: JSON.stringify({device: 'android', ...body})}), env, url, fetchFn);
}

test('from the first tap to a token, with nothing kept here', async () => {
  const asked = [];
  const google = async (url, init) => {
    const params = Object.fromEntries(new URLSearchParams(init.body));
    asked.push(params);
    return Response.json(params.grant_type === 'refresh_token' ?
        {access_token: 'access', expires_in: 3599} :
        {access_token: 'first', refresh_token: 'refresh'});
  };
  const {url, state} = await (await post(
      '/doc/connect', {port: 40123, challenge: CHALLENGE})).json();
  const auth = new URL(url).searchParams;
  assert.equal(auth.get('scope'), 'https://www.googleapis.com/auth/drive.file');
  assert.equal(auth.get('redirect_uri'), 'http://127.0.0.1:40123/doc');
  assert.equal(auth.get('trigger_onepick'), 'true');
  assert.equal(auth.get('code_challenge'), CHALLENGE);
  assert.equal(auth.get('state'), state);

  const {grant} = await (await post('/doc/grant',
      {state, code: 'code', file: FILE, verifier: 'v'}, undefined, google))
      .json();
  assert.ok(!grant.includes(FILE) && !atob(
      grant.replaceAll('-', '+').replaceAll('_', '/')).includes('refresh'));
  const answer = await post('/doc/token', {grant}, undefined, google);
  assert.deepEqual(await answer.json(),
      {file: FILE, token: 'access', expires_in: 3599});
  assert.equal(asked[0].redirect_uri, 'http://127.0.0.1:40123/doc');
  assert.equal(asked[0].code_verifier, 'v');
  assert.equal(asked[1].refresh_token, 'refresh');

  // Withdrawn at Google: the phone is told to connect again.
  const gone = async () => new Response('{}', {status: 400});
  assert.equal((await post('/doc/token', {grant}, undefined, gone)).status,
      410);
});

test('documents may have a client of their own', async () => {
  const own = {...env, DOCS_CLIENT_ID: 'desktop', DOCS_CLIENT_SECRET: 's2'};
  const ask = {device: 'android', port: 40123, challenge: CHALLENGE};
  const idOf = async (e) => new URL((await connectUrl(e, ask, Date.now())).url)
      .searchParams.get('client_id');
  assert.equal(await idOf(own), 'desktop');
  assert.equal(await idOf(env), 'client');
});

test('only the phone it was made for gets in', async () => {
  const status = async (...args) => (await post(...args)).status;
  const grant = await seal(env, 'grant',
      {device: 'other-phone', file: FILE, refresh: 'r'});
  assert.equal(await status('/doc/token', {grant}), 410);
  assert.equal(await status('/doc/token', {grant: 'x' + grant}), 410);
  assert.equal(await status('/doc/token', {grant}, 'wrong'), 401);
  const ask = {port: 40123, challenge: CHALLENGE};
  assert.equal(await status(
      '/doc/connect', {...ask, device: 'mac-home'}, 'mac-token'), 403);
  assert.equal(await status('/doc/connect', {...ask, port: 80}), 400);
  assert.equal(await status('/doc/connect', {...ask, challenge: 'x'}), 400);
  assert.equal(await status('/doc/callback', {}), 404);
});

test('late, foreign or incomplete answers make no grant', async () => {
  const state = (until, device = 'android') =>
    seal(env, 'state', {device, port: 40123, until});
  const soon = Date.now() + 60_000;
  const rest = {code: 'c', file: FILE, verifier: 'v'};
  const status = async (body) => (await post('/doc/grant', body)).status;
  assert.equal(await status({...rest, state: await state(1)}), 410);
  assert.equal(await status({...rest, state: await state(soon, 'x')}), 410);
  assert.equal(await status({...rest, state: 'made up'}), 410);
  assert.equal(await status(
      {...rest, state: await state(soon), file: ''}), 400);
  assert.equal(await unseal(env, 'grant', await state(soon)), null);
});
