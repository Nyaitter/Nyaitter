'use strict';

// 第88ラウンドC: 存在しないユーザーへのフォロー、DMのホストと参加状態の
// 不整合、検索除外状態の露出を防ぐ回帰テスト。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const { NyaitterAuthManager } = require('../services/auth/fixtures/nyaitterAuth');
const config = require('../config');
const { serializeUser } = require('../utils/serialize');

config.dm.e2eEnabled = false;

async function setup(t) {
  const db = new InMemoryAdapter();
  const host = await db.createUser({
    name: 'host88',
    settings: { dm_invitation: 'require_approval' },
  });
  const member = await db.createUser({
    name: 'member88',
    settings: { dm_invitation: 'require_approval' },
  });
  const third = await db.createUser({
    name: 'third88',
    settings: { dm_invitation: 'require_approval' },
  });
  const session = await new SessionManager({ dbAdapter: db }).createSession(host.id, {});
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('/users', require('./users'));
  app.use('/dm', require('./dm'));
  app.use('/auth', require('./auth'));
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, body, token = session.token) => {
    const res = await fetch(base + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };
  return { db, host, member, third, session, call };
}

async function makeAppToken(db, ownerId) {
  const manager = new NyaitterAuthManager({ dbAdapter: db });
  const request = await manager.createAuthorizationRequest({
    app_id: 'app-profile-88',
    api_token: 'token-app-profile-88',
    name: 'app-profile-88',
    redirect_uri: 'https://example.com/callback',
    scopes: ['profile:read', 'continuous_access'],
  }, null);
  const approved = await manager.approveAuthorization(
    request.request_id,
    ownerId,
    ['profile:read', 'continuous_access'],
  );
  const exchanged = await manager.exchangeCodeForToken(
    { app_id: 'app-profile-88', api_token: 'token-app-profile-88', code: approved.code },
    db,
  );
  assert.ok(exchanged.access_token);
  return exchanged.access_token;
}

test('存在しないユーザーを新規フォローできないが、残った関係は解除できる', async (t) => {
  const { db, host, member, call } = await setup(t);

  const missing = await call('POST', '/users/999999/follow', {});
  assert.equal(missing.status, 404);
  assert.equal(await db.isFollowing(host.id, 999999), false);
  await assert.rejects(
    () => db.toggleFollow(host.id, 999998),
    (error) => error.statusCode === 404,
  );

  // 削除済み相手への関係が残っている場合は、掃除のため解除だけを通す。
  db.follows.set(`${host.id}:999999`, new Date().toISOString());
  db._updateFollowIndexes(host.id, 999999, true);
  const cleanup = await call('POST', '/users/999999/follow', {});
  assert.equal(cleanup.status, 200);
  assert.equal(cleanup.body.following, false);
  assert.equal(await db.isFollowing(host.id, 999999), false);

  // ブロック一覧を直接更新した場合も、既存フォローの解除は妨げない。
  await db.toggleFollow(host.id, member.id);
  await db.updateUserProfile(host.id, { block: [member.id] });
  const unblockCleanup = await call('POST', `/users/${member.id}/follow`, {});
  assert.equal(unblockCleanup.status, 200);
  assert.equal(unblockCleanup.body.following, false);
  const refollow = await call('POST', `/users/${member.id}/follow`, {});
  assert.equal(refollow.status, 403);
});

test('DMメンバーを外すと参加済み状態も外れ、再招待は承認待ちに戻る', async (t) => {
  const { db, host, member, call } = await setup(t);
  const dm = await db.createGroupDm({
    hostId: host.id,
    member: [host.id, member.id],
    accepted: [host.id, member.id],
    title: 'dm88',
  });

  const removed = await call('PUT', `/dm/${dm.id}`, { member: [host.id] });
  assert.equal(removed.status, 200);
  let stored = await db.getGroupDm(dm.id);
  assert.deepEqual(stored.member, [host.id]);
  assert.deepEqual(stored.accepted, [host.id]);

  const readded = await call('PUT', `/dm/${dm.id}`, { member: [host.id, member.id] });
  assert.equal(readded.status, 200);
  stored = await db.getGroupDm(dm.id);
  assert.deepEqual(stored.member, [host.id, member.id]);
  assert.deepEqual(stored.accepted, [host.id]);
});

test('DMホストは更新後の参加済みメンバーにだけ委譲できる', async (t) => {
  const { db, host, member, third, call } = await setup(t);
  const dm = await db.createGroupDm({
    hostId: host.id,
    member: [host.id, member.id, third.id],
    accepted: [host.id, member.id, third.id],
    title: 'dm88-host',
  });

  const removedHost = await call('PUT', `/dm/${dm.id}`, {
    member: [host.id, third.id],
    host_id: member.id,
  });
  assert.equal(removedHost.status, 400);
  let stored = await db.getGroupDm(dm.id);
  assert.deepEqual(stored.member, [host.id, member.id, third.id]);
  assert.equal(stored.host_id, host.id);

  const pending = await db.createGroupDm({
    hostId: host.id,
    member: [host.id, member.id],
    accepted: [host.id],
    title: 'dm88-pending-host',
  });
  const pendingHost = await call('PUT', `/dm/${pending.id}`, { host_id: member.id });
  assert.equal(pendingHost.status, 400);
  stored = await db.getGroupDm(pending.id);
  assert.equal(stored.host_id, host.id);

  const transferred = await call('PUT', `/dm/${dm.id}`, { host_id: member.id });
  assert.equal(transferred.status, 200);
  stored = await db.getGroupDm(dm.id);
  assert.equal(stored.host_id, member.id);
});

test('検索除外状態は本人と連携アプリへ出さず、管理者向けだけに含める', async (t) => {
  const { db, host, session, call } = await setup(t);
  await db.setUserStatus(host.id, { shadow: true });
  const user = await db.getUserById(host.id);

  const self = await serializeUser(db, user, host.id);
  assert.equal('shadow' in self, false);
  const appView = await serializeUser(db, user, null);
  assert.equal('shadow' in appView, false);
  const adminView = await serializeUser(db, user, null, null, { includeSearchExclusion: true });
  assert.equal(adminView.shadow, true);

  const bySession = await call('GET', '/auth/me', undefined, session.token);
  assert.equal(bySession.status, 200);
  assert.equal('shadow' in bySession.body.user, false);

  const appToken = await makeAppToken(db, host.id);
  const byApp = await call('GET', '/auth/me', undefined, appToken);
  assert.equal(byApp.status, 200);
  assert.equal('shadow' in byApp.body.user, false);
});
