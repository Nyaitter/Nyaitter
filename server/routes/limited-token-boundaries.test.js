'use strict';

// 限定的なトークン（Bot／連携アプリ）では、DM暗号化鍵の差し替え・
// ログイン安全設定の変更・グループ所有権の譲渡ができないことの回帰テスト。

const assert = require('node:assert/strict');
const { test, before, after } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const BotTokenManager = require('../services/auth/BotTokenManager');
const NyaitterAuthManager = require('../services/auth/NyaitterAuthManager');
const config = require('../config');
const dmRouter = require('./dm');
const usersRouter = require('./users');
const groupsRouter = require('./groups');

const GROUP_ID = '123e4567-e89b-42d3-a456-426614174002';
const PUBLIC_KEY = 'A'.repeat(100);

let server;
let base;
let db;
let sessionToken;
let botToken;
let appToken;
let ownerId;
let otherId;

before(async () => {
  config.dm.e2eEnabled = true;
  db = new InMemoryAdapter();
  const owner = await db.createUser({ scid: 'owner_user', name: 'Owner', auth_provider: 'scratch' });
  ownerId = owner.id;
  const other = await db.createUser({ scid: 'other_user', name: 'Other', auth_provider: 'scratch' });
  otherId = other.id;
  await db.updateUserProfile(ownerId, { settings: { reject_unknown_login: true } });

  const session = await new SessionManager({ dbAdapter: db }).createSession(ownerId, {});
  sessionToken = session.token;
  const bot = await new BotTokenManager({ dbAdapter: db }).createBotToken(ownerId, { name: 'orig' });
  botToken = bot.token;

  const manager = new NyaitterAuthManager({ dbAdapter: db });
  const request = await manager.createAuthorizationRequest({
    app_id: 'app-boundary',
    api_token: 'token-boundary',
    name: 'App Boundary',
    redirect_uri: 'https://example.com/callback',
    scopes: ['profile:read', 'continuous_access'],
  }, null);
  const approved = await manager.approveAuthorization(request.request_id, ownerId, ['profile:read', 'continuous_access']);
  const exchanged = await manager.exchangeCodeForToken({ app_id: 'app-boundary', api_token: 'token-boundary', code: approved.code }, db);
  appToken = exchanged.access_token;
  assert.ok(appToken);

  const group = await db.createGroup({ id: GROUP_ID, ownerId, name: 'g', visibility: 'open' });
  await db.createGroupMembership({ groupId: group.id, userId: ownerId, status: 'active' });
  await db.createGroupMembership({ groupId: group.id, userId: otherId, status: 'active' });
  await db.createGroupRole({ id: '11111111-1111-4111-8111-111111111111', groupId: group.id, name: 'admin', permissions: [], isSystem: true, sortOrder: 1 });

  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('/dm', dmRouter);
  app.use('/users', usersRouter);
  app.use('/groups', groupsRouter);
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

test('Botトークンと連携アプリのトークンではDM暗号化の公開鍵を登録・更新できない', async () => {
  for (const token of [botToken, appToken]) {
    const res = await call('POST', '/dm/keys', token, { public_key: PUBLIC_KEY });
    assert.equal(res.status, 403);
  }
  const rows = await db.getDmPublicKeys([ownerId]);
  assert.equal(rows.length, 0);

  const bySession = await call('POST', '/dm/keys', sessionToken, { public_key: PUBLIC_KEY });
  assert.equal(bySession.status, 200);
  const stored = await db.getDmPublicKeys([ownerId]);
  assert.equal(stored.length, 1);
  assert.equal(stored[0].public_key, PUBLIC_KEY);
});

test('Botトークンでは不明なログインの拒否を解除できないが、プロフィール更新はできる', async () => {
  const res = await call('PUT', '/users/me', botToken, {
    name: 'Owner Renamed',
    settings: { reject_unknown_login: false },
  });
  assert.equal(res.status, 200);
  const user = await db.getUserById(ownerId);
  assert.equal(user.settings?.reject_unknown_login, true);
  assert.equal(user.name, 'Owner Renamed');

  const bySession = await call('PUT', '/users/me', sessionToken, {
    settings: { reject_unknown_login: false },
  });
  assert.equal(bySession.status, 200);
  const afterSession = await db.getUserById(ownerId);
  assert.equal(afterSession.settings?.reject_unknown_login, false);
});

test('Botトークンではグループのオーナー権限を譲渡できない', async () => {
  const res = await call('POST', `/groups/${GROUP_ID}/transfer-owner`, botToken, { user_id: otherId });
  assert.equal(res.status, 403);
  const group = await db.getGroupById(GROUP_ID);
  assert.equal(Number(group.ownerId ?? group.owner_id), ownerId);

  const bySession = await call('POST', `/groups/${GROUP_ID}/transfer-owner`, sessionToken, { user_id: otherId });
  assert.equal(bySession.status, 200);
  const transferred = await db.getGroupById(GROUP_ID);
  assert.equal(Number(transferred.ownerId ?? transferred.owner_id), otherId);
});
