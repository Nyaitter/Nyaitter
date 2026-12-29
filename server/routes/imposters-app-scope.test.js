'use strict';

// 連携アプリの imposters:manage スコープの境界。
// 権限のない連携アプリと Bot トークンではインポスターを扱えず、
// 許可された連携アプリでも本人が操作できるインポスターだけを管理できる。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const crypto = require('node:crypto');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const BotTokenManager = require('../services/auth/BotTokenManager');
const { NyaitterAuthManager } = require('../services/auth/fixtures/nyaitterAuth');
const { setRememberedAccountsCookie } = require('../services/auth/RememberedAccountService');
const { createAppScopeGuard, requiredScopesFor } = require('../middleware/appScopeGuard');
const impostersRouter = require('./imposters');
const authRouter = require('./auth');

async function startApp(t, db) {
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('/imposters', createAppScopeGuard('imposters'), impostersRouter);
  app.use('/auth', authRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
}

function bearer(token) {
  return { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
}

async function makeAppToken(db, ownerId, appId, scopes) {
  const manager = new NyaitterAuthManager({ dbAdapter: db });
  const request = await manager.createAuthorizationRequest({
    app_id: appId,
    api_token: `token-${appId}`,
    name: appId,
    redirect_uri: 'https://example.com/callback',
    scopes: [...scopes, 'continuous_access'],
  }, null);
  const approved = await manager.approveAuthorization(
    request.request_id, ownerId, [...scopes, 'continuous_access'],
  );
  const exchanged = await manager.exchangeCodeForToken(
    { app_id: appId, api_token: `token-${appId}`, code: approved.code },
    db,
  );
  assert.ok(exchanged.access_token);
  return exchanged.access_token;
}

async function makeWildcardAppToken(db, ownerId, appId) {
  const accessTokenId = crypto.randomBytes(16).toString('hex');
  const raw = crypto.randomBytes(32).toString('hex');
  const hash = crypto.createHash('sha256').update(raw).digest('hex');
  await db.createAuthorizedApp(ownerId, appId, `hash-${appId}`, appId, null, ['*'], accessTokenId, hash);
  return `nyauth_${accessTokenId}_${raw}`;
}

function rememberedCookie(accounts) {
  let value = null;
  const res = {
    cookie: (name, cookieValue) => { value = cookieValue; },
    clearCookie: () => {},
  };
  setRememberedAccountsCookie(res, accounts);
  return `nyaitter_accounts=${encodeURIComponent(value)}`;
}

async function setup() {
  const db = new InMemoryAdapter();
  const owner = await db.createUser({ scid: 'owner_app_scope', name: 'owner_app_scope' });
  const other = await db.createUser({ scid: 'other_app_scope', name: 'other_app_scope' });
  const member = await db.createUser({ scid: 'member_app_scope', name: 'member_app_scope' });
  const owned = await db.createUser({
    name: 'owned imposter',
    auth_provider: 'imposter',
    settings: { imposter: { parent_id: owner.id, members: [] } },
  });
  const othersImposter = await db.createUser({
    name: 'other imposter',
    auth_provider: 'imposter',
    settings: { imposter: { parent_id: other.id, members: [] } },
  });
  return { db, owner, other, member, owned, othersImposter };
}

test('インポスターの経路はすべて imposters:manage で判定する', () => {
  assert.deepEqual(requiredScopesFor('imposters', 'GET', '/'), ['imposters:manage']);
  assert.deepEqual(requiredScopesFor('imposters', 'POST', '/'), ['imposters:manage']);
  assert.deepEqual(requiredScopesFor('imposters', 'POST', '/12/members'), ['imposters:manage']);
  assert.deepEqual(requiredScopesFor('imposters', 'PATCH', '/12/members/34'), ['imposters:manage']);
  assert.deepEqual(requiredScopesFor('imposters', 'DELETE', '/12/members/34'), ['imposters:manage']);
  assert.deepEqual(requiredScopesFor('imposters', 'DELETE', '/12'), ['imposters:manage']);
});

test('imposters:manage のない連携アプリと Bot トークンではインポスターを扱えない', async (t) => {
  const { db, owner, owned } = await setup();
  const base = await startApp(t, db);
  const limitedToken = await makeAppToken(db, owner.id, 'app-no-imposters', ['profile:read', 'posts:write']);
  const bot = await new BotTokenManager({ dbAdapter: db }).createBotToken(owner.id, { name: 'bot-no-imposters' });

  for (const headers of [bearer(limitedToken), bearer(bot.token)]) {
    const list = await fetch(`${base}/imposters`, { headers });
    assert.equal(list.status, 403);

    const create = await fetch(`${base}/imposters`, {
      method: 'POST', headers, body: JSON.stringify({ name: 'blocked imposter' }),
    });
    assert.equal(create.status, 403);

    const remove = await fetch(`${base}/imposters/${owned.id}`, { method: 'DELETE', headers });
    assert.equal(remove.status, 403);

    const switchAccount = await fetch(`${base}/auth/imposters/${owned.id}/switch`, {
      method: 'POST', headers, body: '{}',
    });
    assert.equal(switchAccount.status, 403);
  }
  assert.equal((await db.getImpostersByParentId(owner.id)).length, 1);
  assert.ok(await db.getUserById(owned.id));

  const limitedList = await fetch(`${base}/imposters`, { headers: bearer(limitedToken) });
  assert.equal((await limitedList.json()).error, 'Insufficient scope');
});

test('imposters:manage を持つ連携アプリは本人配下のインポスターだけを管理できる', async (t) => {
  const { db, owner, other, member, owned, othersImposter } = await setup();
  const base = await startApp(t, db);
  const token = await makeAppToken(db, owner.id, 'app-imposters', ['imposters:manage']);
  const otherToken = await makeAppToken(db, other.id, 'app-other-imposters', ['imposters:manage']);

  const list = await fetch(`${base}/imposters`, { headers: bearer(token) });
  assert.equal(list.status, 200);
  assert.deepEqual((await list.json()).imposters.map((imposter) => imposter.id), [owned.id]);

  const create = await fetch(`${base}/imposters`, {
    method: 'POST', headers: bearer(token), body: JSON.stringify({ name: 'created by app' }),
  });
  assert.equal(create.status, 201);
  const created = (await create.json()).imposter;
  assert.equal(created.imposter.role, 'owner');
  assert.equal(created.imposter.members.length, 0);

  const addMember = await fetch(`${base}/imposters/${owned.id}/members`, {
    method: 'POST', headers: bearer(token), body: JSON.stringify({ user_id: member.id, role: 'editor' }),
  });
  assert.equal(addMember.status, 200);
  assert.deepEqual((await addMember.json()).imposter.imposter.members, [{ user_id: member.id, role: 'editor' }]);

  const updateRole = await fetch(`${base}/imposters/${owned.id}/members/${member.id}`, {
    method: 'PATCH', headers: bearer(token), body: JSON.stringify({ role: 'manager' }),
  });
  assert.equal(updateRole.status, 200);
  assert.deepEqual((await updateRole.json()).imposter.imposter.members, [{ user_id: member.id, role: 'manager' }]);

  const removeMember = await fetch(`${base}/imposters/${owned.id}/members/${member.id}`, {
    method: 'DELETE', headers: bearer(token),
  });
  assert.equal(removeMember.status, 200);
  assert.deepEqual((await removeMember.json()).imposter.imposter.members, []);

  // 他人のインポスターは一覧に出ず、メンバー管理も削除もできない。
  const otherList = await fetch(`${base}/imposters`, { headers: bearer(otherToken) });
  assert.deepEqual((await otherList.json()).imposters.map((imposter) => imposter.id), [othersImposter.id]);

  const otherAdd = await fetch(`${base}/imposters/${owned.id}/members`, {
    method: 'POST', headers: bearer(otherToken), body: JSON.stringify({ user_id: member.id, role: 'editor' }),
  });
  assert.equal(otherAdd.status, 403);

  const otherRemove = await fetch(`${base}/imposters/${owned.id}`, {
    method: 'DELETE', headers: bearer(otherToken),
  });
  assert.equal(otherRemove.status, 403);
  assert.ok(await db.getUserById(owned.id));

  const ownerRemoveOther = await fetch(`${base}/imposters/${othersImposter.id}`, {
    method: 'DELETE', headers: bearer(token),
  });
  assert.equal(ownerRemoveOther.status, 403);
  assert.ok(await db.getUserById(othersImposter.id));

  const ownedRemove = await fetch(`${base}/imposters/${created.id}`, {
    method: 'DELETE', headers: bearer(token),
  });
  assert.equal(ownedRemove.status, 200);
  assert.equal(await db.getUserById(created.id), null);
});

test('全権限の連携アプリトークンでは本人配下のインポスターを管理できる', async (t) => {
  const { db, owner, owned } = await setup();
  const base = await startApp(t, db);
  const token = await makeWildcardAppToken(db, owner.id, 'app-wildcard-imposters');

  const list = await fetch(`${base}/imposters`, { headers: bearer(token) });
  assert.equal(list.status, 200);
  assert.deepEqual((await list.json()).imposters.map((imposter) => imposter.id), [owned.id]);
});

test('imposters:manage の連携アプリは操作できるインポスターへ切り替えられる', async (t) => {
  const { db, owner, other, owned } = await setup();
  const base = await startApp(t, db);
  const token = await makeAppToken(db, owner.id, 'app-switch-imposters', ['imposters:manage']);
  const otherToken = await makeAppToken(db, other.id, 'app-switch-other', ['imposters:manage']);

  const switched = await fetch(`${base}/auth/imposters/${owned.id}/switch`, {
    method: 'POST', headers: bearer(token), body: '{}',
  });
  assert.equal(switched.status, 200);
  const data = await switched.json();
  assert.equal(data.success, true);
  assert.equal(data.user.id, owned.id);
  assert.equal(data.user.is_imposter, true);
  assert.equal((await db.getUserSessions(owned.id)).length, 1);

  const blocked = await fetch(`${base}/auth/imposters/${owned.id}/switch`, {
    method: 'POST', headers: bearer(otherToken), body: '{}',
  });
  assert.equal(blocked.status, 403);
});

test('インポスターのアカウントに許可された連携アプリのトークンでは管理も切替もできない', async (t) => {
  const { db, owned } = await setup();
  const base = await startApp(t, db);
  const imposterToken = await makeAppToken(db, owned.id, 'app-imposter-account', ['imposters:manage']);

  const create = await fetch(`${base}/imposters`, {
    method: 'POST', headers: bearer(imposterToken), body: JSON.stringify({ name: 'nested imposter' }),
  });
  assert.equal(create.status, 403);

  const remove = await fetch(`${base}/imposters/${owned.id}`, {
    method: 'DELETE', headers: bearer(imposterToken),
  });
  assert.equal(remove.status, 403);
  assert.ok(await db.getUserById(owned.id));

  const switched = await fetch(`${base}/auth/imposters/${owned.id}/switch`, {
    method: 'POST', headers: bearer(imposterToken), body: '{}',
  });
  assert.equal(switched.status, 403);
});

test('端末のセッションは従来どおりインポスターを管理・切替できる', async (t) => {
  const { db, owner, owned } = await setup();
  const base = await startApp(t, db);
  const session = await new SessionManager({ dbAdapter: db }).createSession(owner.id, {});

  const list = await fetch(`${base}/imposters`, { headers: bearer(session.token) });
  assert.equal(list.status, 200);
  assert.deepEqual((await list.json()).imposters.map((imposter) => imposter.id), [owned.id]);

  const cookie = rememberedCookie([{ token: session.token, userId: owner.id }]);
  const switched = await fetch(`${base}/auth/imposters/${owned.id}/switch`, {
    method: 'POST',
    headers: { ...bearer(session.token), cookie },
    body: '{}',
  });
  assert.equal(switched.status, 200);
});
