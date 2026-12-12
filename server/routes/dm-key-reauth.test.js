'use strict';

// キーコードの初回設定とリセットに要る、ログイン手段での本人確認のテスト。

const assert = require('node:assert/strict');
const { test, before, after } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const { defaultRegistry } = require('../services/auth/AuthProviderRegistry');
const config = require('../config');
const dmRouter = require('./dm');
const authRouter = require('./auth');

const b64 = (char, length) => char.repeat(length);
const material = (seed) => ({
  public_key: b64(seed, 100),
  wrapped_private_key: b64(seed.toLowerCase(), 120),
  salt: b64('s', 22),
  challenge: b64(seed.toLowerCase(), 80),
  kdf_params: { algorithm: 'PBKDF2-HMAC-SHA256', iterations: 1200000 },
});

let server;
let base;
let db;
let userId;
let token;
let secondToken;
let answer;

before(async () => {
  config.dm.e2eEnabled = true;
  // メール方式を、コード固定の検証用実装に差し替える。
  defaultRegistry.register({
    name: 'email',
    displayName: 'メールアドレス',
    canCreateAccount: true,
    isEnabled: () => true,
    initiate: async () => ({ success: true }),
    verify: async (req, payload) => (payload.code === '123456'
      ? { success: true, identity: { authProvider: 'email', externalId: String(payload.email).toLowerCase() } }
      : { success: false, error: '認証コードが一致しません。' }),
  });
  db = new InMemoryAdapter();
  const user = await db.createUser({ scid: 'reauth_user', name: 'Reauth', auth_provider: 'scratch' });
  userId = user.id;
  await db.linkAuthProvider(userId, 'email', 'owner@example.com', {});
  const sessions = new SessionManager({ dbAdapter: db });
  token = (await sessions.createSession(userId, {})).token;
  secondToken = (await sessions.createSession(userId, {})).token;

  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('/dm', dmRouter);
  app.use('/auth', authRouter);
  server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

async function call(method, path, authToken, body) {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${authToken}` },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

async function saveMaterial(authToken, path, seed, extra = {}) {
  const issued = await call('POST', '/dm/keys/challenge/answer', authToken, {});
  assert.equal(issued.status, 200);
  answer = issued.data.answer;
  return call('POST', path, authToken, { ...material(seed), ...extra });
}

async function reauthenticate(authToken) {
  const initiated = await call('POST', '/auth/reauth/email/initiate', authToken, { email: 'owner@example.com' });
  assert.equal(initiated.status, 200);
  const verified = await call('POST', '/auth/reauth/email/verify', authToken, {
    email: 'owner@example.com',
    code: '123456',
  });
  assert.equal(verified.status, 200);
}

test('本人確認なしでは初回設定できない', async () => {
  const setup = await saveMaterial(token, '/dm/keys/setup', 'A');
  assert.equal(setup.status, 403);
  assert.equal(setup.data.code, 'dm-key-reauth-required');
  const state = await call('GET', '/dm/keys/material', token);
  assert.equal(state.data.configured, false);
  assert.equal(state.data.reauthenticated, false);
});

test('紐付いていない宛先と作成できない方式では本人確認できない', async () => {
  const other = await call('POST', '/auth/reauth/email/initiate', token, { email: 'other@example.com' });
  assert.equal(other.status, 403);
  const wrongIdentity = await call('POST', '/auth/reauth/email/verify', token, {
    email: 'other@example.com',
    code: '123456',
  });
  assert.equal(wrongIdentity.status, 403);
  const passkey = await call('POST', '/auth/reauth/passkey/initiate', token, {});
  assert.equal(passkey.status, 403);
});

test('本人確認のあと初回設定でき、通知が届き、確認は消費される', async () => {
  await reauthenticate(token);
  const state = await call('GET', '/dm/keys/material', token);
  assert.equal(state.data.reauthenticated, true);

  const setup = await saveMaterial(token, '/dm/keys/setup', 'A');
  assert.equal(setup.status, 200);

  const afterSetup = await call('GET', '/dm/keys/material', token);
  assert.equal(afterSetup.data.configured, true);
  assert.equal(afterSetup.data.proved, true);
  assert.equal(afterSetup.data.reauthenticated, false);

  const notifications = await db.getNotifications(userId, 50, 0);
  assert.ok(notifications.some((n) => n.type === 'dm_key_code_setup'));
});

test('未証明セッションのリセットも本人確認が要る', async () => {
  const reset = await saveMaterial(secondToken, '/dm/keys/reset', 'B');
  assert.equal(reset.status, 403);
  assert.equal(reset.data.code, 'dm-key-reauth-required');

  await reauthenticate(secondToken);
  const resetAfter = await saveMaterial(secondToken, '/dm/keys/reset', 'B');
  assert.equal(resetAfter.status, 200);

  const notifications = await db.getNotifications(userId, 50, 0);
  assert.ok(notifications.some((n) => n.type === 'dm_key_code_reset'));
});

test('証明済みセッションの変更は本人確認なしで従来どおりできる', async () => {
  const changed = await saveMaterial(secondToken, '/dm/keys/change', 'C', { public_key: undefined });
  assert.equal(changed.status, 200);
});
