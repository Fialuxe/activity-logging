// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

/** @fileoverview Tests for doc.js and the /doc/ routes. */

import assert from 'node:assert/strict';
import {test} from 'node:test';

import {handleDoc} from '../index.js';
import {seal, unseal} from '../doc.js';

const env = {
  GOOGLE_CLIENT_ID: 'client', GOOGLE_CLIENT_SECRET: 'secret',
  DEVICE_TOKENS: '{"android":"phone-token","mac-home":"mac-token"}',
};
const NONCE = 'n'.repeat(22);
const FILE = 'f'.repeat(44);

function call(method, path, body, token = 'phone-token', fetchFn) {
  const url = new URL('https://log.example.com' + path);
  return handleDoc(new Request(url, {method,
    headers: {authorization: 'Bearer ' + token},
    ...(body ? {body: JSON.stringify(body)} : {})}), env, url, fetchFn);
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
  const {url} = await (await call(
      'POST', '/doc/connect', {device: 'android', nonce: NONCE})).json();
  const auth = new URL(url).searchParams;
  assert.equal(auth.get('scope'), 'https://www.googleapis.com/auth/drive.file');
  assert.equal(auth.get('redirect_uri'), 'https://log.example.com/doc/callback');
  assert.equal(auth.get('trigger_onepick'), 'true');

  const back = new URLSearchParams(
      {state: auth.get('state'), code: 'code', picked_file_ids: FILE});
  const page = await call('GET', '/doc/callback?' + back, null, '', google);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.ok(!html.includes('refresh"}') && !html.includes(FILE));
  const link = new URL(/<a href="([^"]+)"/.exec(html)[1]
      .replaceAll('&#38;', '&'));
  assert.equal(link.protocol, 'io.github.fialuxe.activitylog:');
  assert.equal(link.searchParams.get('nonce'), NONCE);

  const grant = link.searchParams.get('grant');
  const answer = await call(
      'POST', '/doc/token', {device: 'android', grant}, undefined, google);
  assert.deepEqual(await answer.json(),
      {file: FILE, token: 'access', expires_in: 3599});
  assert.equal(asked[0].redirect_uri, 'https://log.example.com/doc/callback');
  assert.equal(asked[1].refresh_token, 'refresh');

  // Withdrawn at Google: the phone is told to connect again.
  const gone = async () => new Response('{}', {status: 400});
  assert.equal((await call(
      'POST', '/doc/token', {device: 'android', grant}, undefined, gone))
      .status, 410);
});

test('only the phone it was made for gets in', async () => {
  const never = () => assert.fail('asked Google');
  const status = async (...args) => (await call(...args, never)).status;
  const grant = await seal(env, 'grant',
      {device: 'other-phone', file: FILE, refresh: 'r'});
  assert.equal(await status('POST', '/doc/token',
      {device: 'android', grant}, 'phone-token'), 410);
  assert.equal(await status('POST', '/doc/token',
      {device: 'android', grant: 'x' + grant}, 'phone-token'), 410);
  assert.equal(await status('POST', '/doc/token',
      {device: 'android', grant}, 'wrong'), 401);
  assert.equal(await status('POST', '/doc/connect',
      {device: 'mac-home', nonce: NONCE}, 'mac-token'), 403);
  assert.equal(await status('POST', '/doc/connect',
      {device: 'android', nonce: 'short'}, 'phone-token'), 400);
  // A sealed state is no grant.
  const state = await seal(env, 'state', {device: 'android'});
  assert.equal(await unseal(env, 'grant', state), null);
});

test('coming back late, refused or without a file leads nowhere', async () => {
  const never = () => assert.fail('asked Google');
  const back = async (until, rest) => {
    const state = await seal(env, 'state',
        {device: 'android', nonce: NONCE, until});
    const page = await call('GET',
        '/doc/callback?' + new URLSearchParams({state, ...rest}), null, '',
        never);
    assert.equal(page.status, 400);
    assert.ok(!(await page.text()).includes('<a '));
  };
  const soon = Date.now() + 60_000;
  await back(1, {code: 'c', picked_file_ids: FILE});
  await back(soon, {error: 'access_denied'});
  await back(soon, {code: 'c'});
  assert.equal((await call('GET', '/doc/callback?state=x&code=c', null, '',
      never)).status, 400);
});
