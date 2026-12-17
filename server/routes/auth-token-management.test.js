'use strict';

// 資格情報の管理（Botトークンの発行・連携の承認など）は対話セッション専用で、
// Botトークンや連携アプリのトークンでは実行できないことの回帰テスト。

const assert = require('node:assert/strict');
const { test, before, after } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const BotTokenManager = require('../services/auth/BotTokenManager');
const { NyaitterAuthManager } = require('../services/auth/fixtures/nyaitterAuth');
const authRouter = require('./auth');
const nyaitterAuthRouter = require('./nyaitterAuth');

let server;
let base;
let db;
let sessionToken;
let botToken;
let userId;

before(async () => {
  db = new InMemoryAdapter();
  const user = await db.createUser({ scid: 'mgmt_user', name: 'Mgmt', auth_provider: 'scratch' });
  userId = user.id;
  const session = await new SessionManager({ dbAdapter: db }).createSession(user.id, {});
  sessionToken = session.token;
  const bot = await new BotTokenManager({ dbAdapter: db }).createBotToken(user.id, { name: 'orig' });
  botToken = bot.token;

  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('/auth', authRouter);
  app.use('/nyaitter-auth', nyaitterAuthRouter);
  server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

async function call(method, path, token, body) {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

test('BotトークンではBotトークンの発行・一覧・削除ができない', async () => {
  const created = await call('POST', '/auth/bot-tokens', botToken, { name: 'minted' });
  assert.equal(created.status, 403);
  assert.equal(created.data.token, undefined);

  const listed = await call('GET', '/auth/bot-tokens', botToken);
  assert.equal(listed.status, 403);

  const removed = await call('DELETE', '/auth/bot-tokens/some-token-id', botToken);
  assert.equal(removed.status, 403);

  const tokens = await new BotTokenManager({ dbAdapter: db }).getUserBotTokens(userId);
  assert.equal(tokens.length, 1);
});

test('Botトークンでは認証プロバイダーの連携を開始・完了・解除できない', async () => {
  const initiated = await call('POST', '/auth/link/scratch/initiate', botToken, { username: 'someone' });
  assert.equal(initiated.status, 403);

  const verified = await call('POST', '/auth/link/scratch/verify', botToken, { username: 'someone', code: 'ABCD1234' });
  assert.equal(verified.status, 403);

  const unlinked = await call('DELETE', '/auth/link/scratch', botToken, {});
  assert.equal(unlinked.status, 403);
});

test('BotトークンではNyaitterAuthの承認と連携アプリの管理ができない', async () => {
  const manager = new NyaitterAuthManager({ dbAdapter: db });
  const created = await manager.createAuthorizationRequest({
    app_id: 'app-x',
    api_token: 'token-x',
    name: 'App X',
    redirect_uri: 'https://example.com/callback',
    scopes: ['profile:read', 'continuous_access'],
  }, null);

  const approved = await call('POST', '/nyaitter-auth/approve', botToken, {
    request_id: created.request_id,
    granted_scopes: ['profile:read', 'continuous_access'],
  });
  assert.equal(approved.status, 403);
  assert.equal(approved.data.code, undefined);

  const autoPass = await call('POST', '/nyaitter-auth/auto-pass', botToken, { request_id: created.request_id });
  assert.equal(autoPass.status, 403);

  const listed = await call('GET', '/nyaitter-auth/authorized-apps', botToken);
  assert.equal(listed.status, 403);

  const patched = await call('PATCH', '/nyaitter-auth/authorized-apps/1', botToken, { scopes: [] });
  assert.equal(patched.status, 403);

  const revoked = await call('DELETE', '/nyaitter-auth/authorized-apps/1', botToken);
  assert.equal(revoked.status, 403);

  await manager.denyAuthorization(created.request_id).catch(() => {});
});

test('対話セッションではBotトークンの発行とNyaitterAuthの承認ができる', async () => {
  const created = await call('POST', '/auth/bot-tokens', sessionToken, { name: 'by-session' });
  assert.equal(created.status, 200);
  assert.ok(created.data.token);

  const manager = new NyaitterAuthManager({ dbAdapter: db });
  const request = await manager.createAuthorizationRequest({
    app_id: 'app-y',
    api_token: 'token-y',
    name: 'App Y',
    redirect_uri: 'https://example.com/callback',
    scopes: ['profile:read'],
  }, null);
  const approved = await call('POST', '/nyaitter-auth/approve', sessionToken, {
    request_id: request.request_id,
    granted_scopes: ['profile:read'],
  });
  assert.equal(approved.status, 200);
  assert.equal(approved.data.success, true);
  assert.ok(approved.data.code);
});
