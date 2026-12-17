'use strict';

// 第90ラウンドC: スコープ判定のパス表記ゆれによる回避と、
// プロフィール取得に混ざる非公開グループ・検索除外・関係情報の露出を防ぐ。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const BotTokenManager = require('../services/auth/BotTokenManager');
const { NyaitterAuthManager } = require('../services/auth/fixtures/nyaitterAuth');
const { createAppScopeGuard, requiredScopesFor } = require('../middleware/appScopeGuard');
const { createGroupWithDefaultRoles } = require('../services/GroupService');

async function startApp(t, db, mount) {
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  mount(app);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
}

async function sessionHeaders(db, userId) {
  const session = await new SessionManager({ dbAdapter: db }).createSession(userId, {});
  return { authorization: `Bearer ${session.token}`, 'content-type': 'application/json' };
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

test('スコープ判定は末尾スラッシュと大文字小文字と重複スラッシュで回避できない', async (t) => {
  assert.deepEqual(requiredScopesFor('users', 'PUT', '/me/'), []);
  assert.deepEqual(requiredScopesFor('users', 'PUT', '/ME'), []);
  assert.deepEqual(requiredScopesFor('users', 'PUT', '//me//'), []);
  assert.deepEqual(requiredScopesFor('users', 'POST', '/123/MUTE/'), []);
  assert.deepEqual(
    requiredScopesFor('users', 'GET', '/me/blocks/'),
    ['users:read', 'read:users'],
  );
  assert.deepEqual(
    requiredScopesFor('users', 'GET', '/123/posts/'),
    ['posts:read', 'read:posts'],
  );
  assert.deepEqual(
    requiredScopesFor('users', 'GET', '/123/groups/'),
    ['groups:read', 'read:groups'],
  );
  assert.deepEqual(
    requiredScopesFor('notifications', 'POST', '//'),
    ['notifications:write', 'write:notifications'],
  );
  assert.deepEqual(
    requiredScopesFor('posts', 'GET', '/123/notes/'),
    ['notes:read', 'read:notes'],
  );

  const db = new InMemoryAdapter();
  const owner = await db.createUser({ name: 'owner90' });
  const target = await db.createUser({ name: 'target90' });
  const writeToken = await makeAppToken(db, owner.id, 'app-write-90', ['users:write']);
  const profileToken = await makeAppToken(db, owner.id, 'app-profile-90', ['profile:read']);
  const noticeToken = await makeAppToken(db, owner.id, 'app-notice-90', ['notifications:read']);
  const base = await startApp(t, db, (app) => {
    app.use('/users', createAppScopeGuard('users'), require('./users'));
    app.use('/notifications', createAppScopeGuard('notifications'), require('./notifications'));
  });

  for (const path of ['/users/me/', '/users/ME']) {
    const res = await fetch(`${base}${path}`, {
      method: 'PUT',
      headers: bearer(writeToken),
      body: JSON.stringify({ name: 'changed90' }),
    });
    assert.equal(res.status, 403, path);
  }
  assert.equal((await db.getUserById(owner.id)).name, 'owner90');

  const mute = await fetch(`${base}/users/${target.id}/mute/`, {
    method: 'POST', headers: bearer(writeToken), body: '{}',
  });
  assert.equal(mute.status, 403);
  assert.deepEqual(await db.getMuteIds(owner.id), []);

  for (const path of ['/users/me/blocks/', `/users/${owner.id}/posts/`, `/users/${owner.id}/groups`]) {
    const res = await fetch(`${base}${path}`, { headers: bearer(profileToken) });
    assert.equal(res.status, 403, path);
  }

  const notice = await fetch(`${base}/notifications//`, {
    method: 'POST',
    headers: bearer(noticeToken),
    body: JSON.stringify({ recipient_id: target.id, type: 'mention', target: { kind: 'post', id: 1 } }),
  });
  assert.equal(notice.status, 403);
});

test('profile:read の連携アプリへ非公開グループと検索除外と関係情報を出さない', async (t) => {
  const db = new InMemoryAdapter();
  const owner = await db.createUser({ name: 'admin90', admin: true });
  const target = await db.createUser({ name: 'target90b' });
  const shadow = await db.createUser({ name: 'shadow90' });
  await db.setUserStatus(shadow.id, { shadow: true });
  await db.updateUserProfile(owner.id, { block: [target.id] });
  await db.toggleMute(owner.id, target.id);
  const group = await createGroupWithDefaultRoles(db, {
    name: 'secret-group-90',
    description: '',
    visibility: 'private',
    category: null,
    ownerId: owner.id,
    iconData: null,
    headerImage: null,
  });

  const profileToken = await makeAppToken(db, owner.id, 'app-profile-only-90', ['profile:read']);
  const fullToken = await makeAppToken(
    db, owner.id, 'app-profile-full-90', ['profile:read', 'users:read', 'groups:read'],
  );
  const bot = await new BotTokenManager({ dbAdapter: db }).createBotToken(owner.id, { name: 'admin bot 90' });
  const base = await startApp(t, db, (app) => {
    app.use('/users', createAppScopeGuard('users'), require('./users'));
  });

  const self = await fetch(`${base}/users/${owner.id}`, { headers: bearer(profileToken) });
  assert.equal(self.status, 200);
  const selfUser = (await self.json()).user;
  assert.deepEqual(selfUser.groups, []);
  assert.equal(selfUser.groups_total, 0);
  assert.ok(!selfUser.group_badges.some((badge) => String(badge.id) === String(group.id)));
  assert.equal('shadow' in selfUser, false);
  assert.equal('relationship' in selfUser, false);

  const targetRes = await fetch(`${base}/users/${target.id}`, { headers: bearer(profileToken) });
  const targetUser = (await targetRes.json()).user;
  assert.equal('relationship' in targetUser, false);
  assert.equal(targetUser.is_muted, false);
  assert.equal('follows_viewer' in targetUser, false);

  const shadowRes = await fetch(`${base}/users/${shadow.id}`, { headers: bearer(profileToken) });
  assert.equal('shadow' in (await shadowRes.json()).user, false);

  const byBot = await fetch(`${base}/users/${shadow.id}`, { headers: bearer(bot.token) });
  assert.equal('shadow' in (await byBot.json()).user, false);

  // 承認のある範囲は従来どおり読める。検索除外だけは出さない。
  const fullSelf = await fetch(`${base}/users/${owner.id}`, { headers: bearer(fullToken) });
  const fullSelfUser = (await fullSelf.json()).user;
  assert.deepEqual(fullSelfUser.groups.map((entry) => String(entry.id)), [String(group.id)]);
  assert.equal('shadow' in fullSelfUser, false);
  const fullTarget = await fetch(`${base}/users/${target.id}`, { headers: bearer(fullToken) });
  const fullTargetUser = (await fullTarget.json()).user;
  assert.equal(fullTargetUser.relationship.viewer_blocks_profile, true);
  assert.equal(fullTargetUser.is_muted, true);
  const fullGroups = await fetch(`${base}/users/${owner.id}/groups`, { headers: bearer(fullToken) });
  assert.equal(fullGroups.status, 200);
  assert.deepEqual(
    (await fullGroups.json()).groups.map((entry) => String(entry.id)),
    [String(group.id)],
  );

  // 管理者本人のセッションでは従来どおり見える。
  const adminHeaders = await sessionHeaders(db, owner.id);
  const byAdmin = await fetch(`${base}/users/${shadow.id}`, { headers: adminHeaders });
  assert.equal((await byAdmin.json()).user.shadow, true);
  const adminSelf = await fetch(`${base}/users/${owner.id}`, { headers: adminHeaders });
  assert.deepEqual(
    (await adminSelf.json()).user.groups.map((entry) => String(entry.id)),
    [String(group.id)],
  );
});
