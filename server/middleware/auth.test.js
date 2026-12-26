'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const config = require('../config');
const {
  apiCachePolicy, connectCors, csrfProtection, flexibleCors, isAllowedRealtimeOrigin,
} = require('./auth');
const { setRememberedAccountsCookie } = require('../services/auth/RememberedAccountService');

const trusted = 'https://client.example.test';
const other = 'https://other.example.test';
const cookies = ['nyaitter_session', 'session', 'nyaitter_accounts', 'nyaitter_stage_guest'];

test.beforeEach((t) => {
  const { cors, federation } = config;
  const { NODE_ENV, DEV_BYPASS_AUTH } = process.env;
  config.cors = { allowedOrigins: [trusted], credentials: true, allowUnknownClient: false };
  config.federation = { publicUrl: 'https://public.example.test' };
  process.env.NODE_ENV = 'test';
  delete process.env.DEV_BYPASS_AUTH;
  t.after(() => {
    Object.assign(config, { cors, federation });
    for (const [key, value] of Object.entries({ NODE_ENV, DEV_BYPASS_AUTH })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
});

async function start(t) {
  const app = express();
  app.use(connectCors, flexibleCors, apiCachePolicy, csrfProtection);
  app.get('/public', (req, res) => res.set('Cache-Control', 'public, max-age=30').end());
  app.use((req, res) => res.sendStatus(204));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await require('node:events').once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  return (headers, method = 'GET', path = '/') => fetch(base + path, { method, headers });
}

test('公開 CORS と Cookie 付き CORS は GET と事前確認の両方で区別する', async (t) => {
  const request = await start(t);
  for (const method of ['GET', 'OPTIONS']) {
    for (const allowUnknownClient of [true, false]) {
      config.cors.allowUnknownClient = allowUnknownClient;
      config.cors.allowedOrigins = allowUnknownClient ? [trusted] : ['*', trusted];
      const open = await request({ origin: other }, method);
      assert.equal(open.headers.get('access-control-allow-origin'), other);
      assert.equal(open.headers.get('access-control-allow-credentials'), null);
      const allowed = await request({ origin: trusted }, method);
      assert.equal(allowed.headers.get('access-control-allow-credentials'), 'true');
    }
  }
  config.cors.credentials = false;
  const disabled = await request({ origin: trusted });
  assert.equal(disabled.headers.get('access-control-allow-credentials'), null);
});

test('Connect と localhost の公開許可は維持し、開発用の例外は本番に広げない', async (t) => {
  const request = await start(t);
  const base = config.server.apiEndpoint.replace(/\/+$/, '');
  for (const path of [base + '/connect', base + '/api/connect']) {
    const connect = await request({ origin: other }, 'OPTIONS', path);
    assert.equal(connect.headers.get('access-control-allow-origin'), other);
    assert.equal(connect.headers.get('access-control-allow-credentials'), null);
  }
  const origin = `http://localhost:${config.server.port || 3000}`;
  const local = await request({ origin });
  assert.equal(local.headers.get('access-control-allow-origin'), origin);
  assert.equal(local.headers.get('access-control-allow-credentials'), null);
  process.env.DEV_BYPASS_AUTH = 'true';
  const dev = await request({ origin: other });
  assert.equal(dev.headers.get('access-control-allow-credentials'), 'true');
  process.env.NODE_ENV = 'production';
  const prod = await request({ origin: other });
  assert.equal(prod.headers.get('access-control-allow-origin'), null);
  assert.equal(prod.headers.get('access-control-allow-credentials'), null);
});

test('ステージゲストを含む Cookie 付き変更は信頼するオリジンだけに許可する', async (t) => {
  const request = await start(t);
  config.cors.allowUnknownClient = true;
  for (const name of cookies) {
    const cookie = name + '=example';
    assert.equal((await request({ origin: trusted, cookie }, 'POST')).status, 204);
    const denied = await request({ origin: other, cookie }, 'POST');
    assert.equal(denied.status, 403);
    await denied.text();
  }
  assert.equal((await request({ origin: other, cookie: 'locale=ja' }, 'POST')).status, 204);
});

test('WebSocket は Cookie の信頼先と、外部クライアントの明示的な認証を区別する', () => {
  const allowed = (headers) => isAllowedRealtimeOrigin({
    protocol: 'https', headers: { host: 'api.example.test', ...headers },
  }, 3000);
  config.cors.allowUnknownClient = true;
  config.cors.credentials = false;
  for (const name of cookies) {
    const cookie = name + '=example';
    assert.equal(allowed({ origin: other, cookie }), false);
    assert.equal(allowed({ origin: trusted, cookie }), true);
    assert.equal(allowed({ origin: 'https://api.example.test', cookie }), true);
    assert.equal(allowed({ origin: config.federation.publicUrl, cookie }), true);
    assert.equal(allowed({ cookie }), true);
  }
  assert.equal(allowed({ origin: other, authorization: 'Bearer example' }), true);
  config.cors.allowUnknownClient = false;
  assert.equal(allowed({ origin: other, authorization: 'Bearer example' }), false);
});

test('API のキャッシュは全認証方式を区別し、明示した公開応答を除き個人用を保存しない', async (t) => {
  const request = await start(t);
  const guest = await request({});
  const vary = guest.headers.get('vary').toLowerCase().split(/,\s*/);
  for (const key of ['cookie', 'authorization', 'x-api-key', 'origin']) assert.ok(vary.includes(key));
  assert.equal(guest.headers.get('cache-control'), null);
  for (const headers of [
    { authorization: 'Bearer example' }, { 'x-api-key': 'example' },
    ...cookies.map((name) => ({ cookie: name + '=example' })),
  ]) {
    const res = await request(headers);
    assert.equal(res.headers.get('cache-control'), 'private, no-store');
  }
  const asset = await request({ cookie: 'nyaitter_session=example' }, 'GET', '/public');
  assert.equal(asset.headers.get('cache-control'), 'public, max-age=30');
});

test('記憶済みアカウントは HTTPS と本番で Secure にし、ローカル HTTP も使える', () => {
  function options(protocol) {
    let saved;
    setRememberedAccountsCookie({
      req: { protocol }, cookie(_name, _value, opts) { saved = opts; },
    }, [{ userId: 1, token: 'example' }]);
    return saved;
  }
  assert.equal(options('http').secure, false);
  assert.equal(options('https').secure, true);
  assert.equal(options('https').httpOnly, true);
  assert.equal(options('https').sameSite, 'lax');
  process.env.NODE_ENV = 'production';
  assert.equal(options('http').secure, true);
});
