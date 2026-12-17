'use strict';

// 第96ラウンド SCOPE: 連携アプリのスコープ境界。
// 符号化IDでのノート作成、グループ内投稿・DM通話・ユーザー検索・
// ステージ作成・グループ処分・予約投稿・通知削除・ログアウトの
// スコープ判定が、承認された範囲どおりに働くことの回帰テスト。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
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

async function setupDb() {
  const db = new InMemoryAdapter();
  const owner = await db.createUser({ name: 'owner96' });
  const target = await db.createUser({ name: 'target96' });
  return { db, owner, target };
}

function mountAll(app) {
  app.use('/posts', createAppScopeGuard('posts'), require('./posts'));
  app.use(require('./notes'));
  app.use('/groups', createAppScopeGuard('groups'), require('./groups'));
  app.use('/calls', createAppScopeGuard('calls'), require('./calls'));
  app.use('/spaces', createAppScopeGuard('spaces'), require('./spaces'));
  app.use('/users', createAppScopeGuard('users'), require('./users'));
  app.use('/notifications', createAppScopeGuard('notifications'), require('./notifications'));
  app.use('/auth', require('./auth'));
}

test('符号化した投稿IDでノートのスコープ判定を回避できない', async (t) => {
  assert.deepEqual(
    requiredScopesFor('posts', 'POST', '/%31/notes'),
    ['notes:write', 'write:notes'],
  );
  assert.deepEqual(
    requiredScopesFor('posts', 'GET', '/%31/notes'),
    ['notes:read', 'read:notes'],
  );

  const { db, owner } = await setupDb();
  const post = await db.createPost({ userId: owner.id, content: 'post96' });
  const writeToken = await makeAppToken(db, owner.id, 'app-posts-96', ['posts:write']);
  const notesToken = await makeAppToken(db, owner.id, 'app-notes-96', ['notes:write']);
  const base = await startApp(t, db, mountAll);

  const blocked = await fetch(`${base}/posts/%${post.id.toString(16)}/notes`, {
    method: 'POST', headers: bearer(writeToken), body: JSON.stringify({ content: 'note96' }),
  });
  // %31 は投稿ID 1 の符号化。posts:write だけではノート作成は通らない。
  const encodedId = encodeURIComponent(String(post.id));
  const blocked2 = await fetch(`${base}/posts/${encodedId}/notes`, {
    method: 'POST', headers: bearer(writeToken), body: JSON.stringify({ content: 'note96' }),
  });
  assert.equal(blocked2.status, 403, `plain ${blocked.status} encoded ${blocked2.status}`);
  assert.equal((await db.listNotesByPost(post.id, owner.id, { limit: 10 })).length, 0);

  const allowed = await fetch(`${base}/posts/${encodedId}/notes`, {
    method: 'POST', headers: bearer(notesToken), body: JSON.stringify({ content: 'note96' }),
  });
  assert.notEqual(allowed.status, 403);
});

test('groups:read のみでグループ内投稿本文は読めない', async (t) => {
  const { db, owner } = await setupDb();
  const group = await createGroupWithDefaultRoles(db, {
    name: 'group96', description: '', visibility: 'private', category: null,
    ownerId: owner.id, iconData: null, headerImage: null,
  });
  const post = await db.createPost({ userId: owner.id, content: 'group post 96', groupId: group.id });
  const groupToken = await makeAppToken(db, owner.id, 'app-groups-96', ['groups:read']);
  const postsToken = await makeAppToken(db, owner.id, 'app-group-posts-96', ['groups:read', 'posts:read']);
  const base = await startApp(t, db, mountAll);

  const blocked = await fetch(`${base}/groups/${group.id}/posts`, { headers: bearer(groupToken) });
  assert.equal(blocked.status, 403);

  const allowed = await fetch(`${base}/groups/${group.id}/posts`, { headers: bearer(postsToken) });
  assert.equal(allowed.status, 200);
  assert.equal((await allowed.json()).posts[0].id, post.id);
});

test('spaces:use のみでDM通話情報は読めない', async (t) => {
  assert.deepEqual(
    requiredScopesFor('calls', 'GET', '/dm/123'),
    ['dm:read', 'read:dm'],
  );
  const { db, owner } = await setupDb();
  const useToken = await makeAppToken(db, owner.id, 'app-use-96', ['spaces:use']);
  const dmToken = await makeAppToken(db, owner.id, 'app-dm-96', ['dm:read']);
  const base = await startApp(t, db, mountAll);

  const blocked = await fetch(`${base}/calls/dm/123`, { headers: bearer(useToken) });
  assert.equal(blocked.status, 403);
  assert.equal((await blocked.json()).error, 'Insufficient scope');

  const allowed = await fetch(`${base}/calls/dm/123`, { headers: bearer(dmToken) });
  // 存在しないDMのためルート側で404等になるが、ガードの Insufficient scope ではない。
  assert.notEqual((await allowed.json()).error, 'Insufficient scope');
});

test('profile:read のみでユーザー検索・おすすめ・プレゼンス・フォロー関係へは届かない', async (t) => {
  assert.deepEqual(requiredScopesFor('users', 'GET', '/search'), ['users:read', 'read:users']);
  assert.deepEqual(requiredScopesFor('users', 'GET', '/recommended'), ['users:read', 'read:users']);
  assert.deepEqual(requiredScopesFor('users', 'POST', '/presence'), ['users:read', 'read:users']);
  assert.deepEqual(
    requiredScopesFor('users', 'GET', '/123/followers'),
    ['users:read', 'read:users'],
  );

  const { db, owner, target } = await setupDb();
  const profileToken = await makeAppToken(db, owner.id, 'app-profile-96', ['profile:read']);
  const usersToken = await makeAppToken(db, owner.id, 'app-users-96', ['profile:read', 'users:read']);
  const base = await startApp(t, db, mountAll);

  for (const path of ['/users/search?q=target96', '/users/recommended', `/users/${target.id}/followers`, `/users/${target.id}/following`, `/users/${target.id}/friends`]) {
    const res = await fetch(`${base}${path}`, { headers: bearer(profileToken) });
    assert.equal(res.status, 403, path);
  }
  const presence = await fetch(`${base}/users/presence`, {
    method: 'POST', headers: bearer(profileToken), body: JSON.stringify({ user_ids: [target.id] }),
  });
  assert.equal(presence.status, 403);

  const search = await fetch(`${base}/users/search?q=target96`, { headers: bearer(usersToken) });
  assert.equal(search.status, 200);
  const followers = await fetch(`${base}/users/${target.id}/followers`, { headers: bearer(usersToken) });
  assert.equal(followers.status, 200);
});

test('一括取得の関係フラグは users:read なしでは出さない', async (t) => {
  const { db, owner, target } = await setupDb();
  const profileToken = await makeAppToken(db, owner.id, 'app-profile-bulk-96', ['profile:read']);
  const usersToken = await makeAppToken(db, owner.id, 'app-users-bulk-96', ['profile:read', 'users:read']);
  const base = await startApp(t, db, mountAll);

  const limited = await fetch(`${base}/users?ids=${target.id}`, { headers: bearer(profileToken) });
  assert.equal(limited.status, 200);
  assert.equal('follows_viewer' in (await limited.json()).users[0], false);

  const full = await fetch(`${base}/users?ids=${target.id}`, { headers: bearer(usersToken) });
  assert.equal(full.status, 200);
  assert.equal('follows_viewer' in (await full.json()).users[0], true);
});

test('spaces:use のみでステージ作成・編集・終了はできない', async (t) => {
  assert.deepEqual(
    requiredScopesFor('calls', 'POST', '/stages'),
    ['spaces:write', 'write:spaces'],
  );
  assert.deepEqual(
    requiredScopesFor('calls', 'PATCH', '/stages/abc'),
    ['spaces:write', 'write:spaces'],
  );
  assert.deepEqual(
    requiredScopesFor('spaces', 'PATCH', '/abc'),
    ['spaces:write', 'write:spaces'],
  );

  const { db, owner } = await setupDb();
  const useToken = await makeAppToken(db, owner.id, 'app-stage-use-96', ['spaces:use']);
  const writeToken = await makeAppToken(db, owner.id, 'app-stage-write-96', ['spaces:write']);
  const base = await startApp(t, db, mountAll);

  const createBlocked = await fetch(`${base}/calls/stages`, {
    method: 'POST', headers: bearer(useToken), body: JSON.stringify({ name: 'stage96' }),
  });
  assert.equal(createBlocked.status, 403);

  const session = await sessionHeaders(db, owner.id);
  const created = await fetch(`${base}/calls/stages`, {
    method: 'POST', headers: session, body: JSON.stringify({ name: 'stage96' }),
  });
  assert.equal(created.status, 201);
  const stageId = (await created.json()).stage.id;

  const endBlocked = await fetch(`${base}/calls/stages/${stageId}`, {
    method: 'PATCH', headers: bearer(useToken), body: JSON.stringify({ status: 'ended' }),
  });
  assert.equal(endBlocked.status, 403);

  const createAllowed = await fetch(`${base}/calls/stages`, {
    method: 'POST', headers: bearer(writeToken), body: JSON.stringify({ name: 'stage96b' }),
  });
  assert.equal(createAllowed.status, 201);
});

test('spaces:use のみでスペースの変更はできないが退出はできる', async (t) => {
  const { db, owner, target } = await setupDb();
  const space = await db.createSpace({
    ownerId: owner.id, name: 'space96', visibility: 'public',
    stage_settings: JSON.stringify({ version: 1, status: 'live', speaker_ids: [], allow_guest_join: false }),
  });
  await db.createSpaceMember({ spaceId: space.id, userId: target.id, role: 'member' });
  const useToken = await makeAppToken(db, target.id, 'app-space-use-96', ['spaces:use']);
  const ownerUseToken = await makeAppToken(db, owner.id, 'app-space-owner-use-96', ['spaces:use']);
  const base = await startApp(t, db, mountAll);

  // 所有者の spaces:use トークンでも、変更はガードで止まる。
  const updateBlocked = await fetch(`${base}/spaces/${space.id}`, {
    method: 'PATCH', headers: bearer(ownerUseToken), body: JSON.stringify({ name: 'changed96' }),
  });
  assert.equal(updateBlocked.status, 403);

  const leave = await fetch(`${base}/spaces/${space.id}/leave`, {
    method: 'POST', headers: bearer(useToken), body: '{}',
  });
  assert.notEqual(leave.status, 403);
  assert.equal(await db.getSpaceMember(space.id, target.id), null);
});

test('groups:write のみで禁止・ロール操作はできない', async (t) => {
  assert.deepEqual(requiredScopesFor('groups', 'POST', '/1/members/2/ban'), []);
  assert.deepEqual(requiredScopesFor('groups', 'POST', '/1/roles'), []);
  assert.deepEqual(requiredScopesFor('groups', 'PATCH', '/1/roles/r1'), []);
  assert.deepEqual(requiredScopesFor('groups', 'PATCH', '/1/members/2'), []);

  const { db, owner, target } = await setupDb();
  const group = await createGroupWithDefaultRoles(db, {
    name: 'group96b', description: '', visibility: 'private', category: null,
    ownerId: owner.id, iconData: null, headerImage: null,
  });
  await db.createGroupMembership({ groupId: group.id, userId: target.id, roleId: null, status: 'active' });
  const writeToken = await makeAppToken(db, owner.id, 'app-group-write-96', ['groups:write']);
  const base = await startApp(t, db, mountAll);

  const ban = await fetch(`${base}/groups/${group.id}/members/${target.id}/ban`, {
    method: 'POST', headers: bearer(writeToken), body: '{}',
  });
  assert.equal(ban.status, 403);

  const role = await fetch(`${base}/groups/${group.id}/roles`, {
    method: 'POST', headers: bearer(writeToken), body: JSON.stringify({ name: 'mod96', permissions: [] }),
  });
  assert.equal(role.status, 403);

  const memberRole = await fetch(`${base}/groups/${group.id}/members/${target.id}`, {
    method: 'PATCH', headers: bearer(writeToken), body: JSON.stringify({ role_id: 'x' }),
  });
  assert.equal(memberRole.status, 403);

  const session = await sessionHeaders(db, owner.id);
  const banBySession = await fetch(`${base}/groups/${group.id}/members/${target.id}/ban`, {
    method: 'POST', headers: session, body: '{}',
  });
  assert.notEqual(banBySession.status, 403);
});

test('posts:read のみで予約投稿は読めない', async (t) => {
  const { db, owner } = await setupDb();
  const scheduled = await db.createPost({
    userId: owner.id, content: 'scheduled 96', scheduledAt: '2030-01-01T00:00:00.000Z',
  });
  const normal = await db.createPost({ userId: owner.id, content: 'normal 96' });
  const postsToken = await makeAppToken(db, owner.id, 'app-sched-96', ['posts:read']);
  const base = await startApp(t, db, mountAll);

  const list = await fetch(`${base}/users/${owner.id}/scheduled`, { headers: bearer(postsToken) });
  assert.equal(list.status, 403);

  const single = await fetch(`${base}/posts/${scheduled.id}`, { headers: bearer(postsToken) });
  assert.equal(single.status, 404);

  const hydrate = await fetch(`${base}/posts/hydrate`, {
    method: 'POST', headers: bearer(postsToken),
    body: JSON.stringify({ post_ids: [scheduled.id, normal.id] }),
  });
  assert.equal(hydrate.status, 200);
  assert.deepEqual((await hydrate.json()).posts.map((post) => Number(post.id)), [Number(normal.id)]);

  const session = await sessionHeaders(db, owner.id);
  const singleBySession = await fetch(`${base}/posts/${scheduled.id}`, { headers: session });
  assert.equal(singleBySession.status, 200);
});

test('非公開設定のいいね・スター一覧は users:read なしの連携アプリへ出さない', async (t) => {
  const { db, owner, target } = await setupDb();
  await db.updateUserProfile(target.id, { settings: { show_like: false, show_star: false } });
  const post = await db.createPost({ userId: owner.id, content: 'liked 96' });
  await db.toggleLike(target.id, post.id);
  const profileToken = await makeAppToken(db, target.id, 'app-likes-96', ['profile:read', 'posts:read']);
  const usersToken = await makeAppToken(db, target.id, 'app-likes-users-96', ['profile:read', 'posts:read', 'users:read']);
  const base = await startApp(t, db, mountAll);

  const blocked = await fetch(`${base}/users/${target.id}/likes`, { headers: bearer(profileToken) });
  assert.equal(blocked.status, 403);

  const allowed = await fetch(`${base}/users/${target.id}/likes`, { headers: bearer(usersToken) });
  assert.equal(allowed.status, 200);
  assert.equal((await allowed.json()).posts[0].id, post.id);
});

test('notifications:read のみで通知は削除できない', async (t) => {
  assert.deepEqual(
    requiredScopesFor('notifications', 'DELETE', '/123'),
    ['notifications:write', 'write:notifications'],
  );
  const { db, owner, target } = await setupDb();
  const notification = await db.createNotification({
    userId: owner.id, type: 'mention', fromUserId: target.id, target: { kind: 'route', value: '#notifications' },
  });
  const readToken = await makeAppToken(db, owner.id, 'app-notice-96', ['notifications:read']);
  const writeToken = await makeAppToken(db, owner.id, 'app-notice-write-96', ['notifications:read', 'notifications:write']);
  const base = await startApp(t, db, mountAll);

  const blocked = await fetch(`${base}/notifications/${notification.id}`, {
    method: 'DELETE', headers: bearer(readToken),
  });
  assert.equal(blocked.status, 403);
  assert.ok(await db.getNotificationById(notification.id));

  const deleted = await fetch(`${base}/notifications/${notification.id}`, {
    method: 'DELETE', headers: bearer(writeToken),
  });
  assert.equal(deleted.status, 200);
  assert.equal(await db.getNotificationById(notification.id), null);
});

test('連携アプリのトークンでのログアウトは所有インポスターのセッションを失効させない', async (t) => {
  const { db, owner } = await setupDb();
  const imposter = await db.createUser({
    name: 'imposter96',
    auth_provider: 'imposter',
    settings: { imposter: { parent_id: owner.id, members: [] } },
  });
  const sessionManager = new SessionManager({ dbAdapter: db });
  const ownerSession = await sessionManager.createSession(owner.id, {});
  const imposterSession = await sessionManager.createSession(imposter.id, {});
  const appToken = await makeAppToken(db, owner.id, 'app-logout-96', ['profile:read']);
  const base = await startApp(t, db, mountAll);

  const res = await fetch(`${base}/auth/logout`, {
    method: 'POST', headers: bearer(appToken), body: '{}',
  });
  assert.equal(res.status, 200);

  assert.ok(await sessionManager.validateToken(ownerSession.token));
  assert.ok(await sessionManager.validateToken(imposterSession.token));

  const sessionRes = await fetch(`${base}/auth/logout`, {
    method: 'POST', headers: bearer(ownerSession.token), body: '{}',
  });
  assert.equal(sessionRes.status, 200);
  assert.equal(await sessionManager.validateToken(ownerSession.token), null);
});
