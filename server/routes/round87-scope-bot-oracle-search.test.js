'use strict';

// 第87ラウンドC: 連携アプリのユーザー変更スコープ、Botトークンによる
// 報告対応、通知とノートの存在確認、ユーザー検索の検索除外の回帰テスト。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const BotTokenManager = require('../services/auth/BotTokenManager');
const { NyaitterAuthManager } = require('../services/auth/fixtures/nyaitterAuth');
const { createAppScopeGuard, requiredScopesFor } = require('../middleware/appScopeGuard');
const { ModerationReportService } = require('../services/ModerationReportService');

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

test('users:write の連携アプリはプロフィールと設定とミュートを変更できない', async (t) => {
  assert.deepEqual(requiredScopesFor('users', 'PUT', '/me'), []);
  assert.deepEqual(requiredScopesFor('users', 'POST', '/123/mute'), []);
  assert.deepEqual(
    requiredScopesFor('users', 'POST', '/123/follow'),
    ['users:write', 'write:users'],
  );
  assert.deepEqual(
    requiredScopesFor('users', 'POST', '/123/block'),
    ['users:write', 'write:users'],
  );

  const db = new InMemoryAdapter();
  const owner = await db.createUser({ name: 'owner87', settings: { lock: false } });
  const target = await db.createUser({ name: 'target87' });
  await db.updateUserProfile(owner.id, { block: [target.id], settings: { lock: false } });
  const token = await makeAppToken(db, owner.id, 'app-users-write-87', ['users:write']);
  const base = await startApp(t, db, (app) => {
    app.use('/users', createAppScopeGuard('users'), require('./users'));
  });

  const profile = await fetch(`${base}/users/me`, {
    method: 'PUT',
    headers: bearer(token),
    body: JSON.stringify({
      name: 'changed by app',
      settings: { lock: true, ng_words: ['secret'] },
      block: [],
    }),
  });
  assert.equal(profile.status, 403);
  const unchanged = await db.getUserById(owner.id);
  assert.equal(unchanged.name, 'owner87');
  assert.equal(Boolean(unchanged.settings?.lock), false);
  assert.deepEqual(unchanged.block, [target.id]);

  const mute = await fetch(`${base}/users/${target.id}/mute`, {
    method: 'POST', headers: bearer(token), body: '{}',
  });
  assert.equal(mute.status, 403);

  const follow = await fetch(`${base}/users/${target.id}/follow`, {
    method: 'POST', headers: bearer(token), body: '{}',
  });
  assert.equal(follow.status, 403, 'ブロック中はフォローできない');
  await db.updateUserProfile(owner.id, { block: [] });
  const followAfterUnblock = await fetch(`${base}/users/${target.id}/follow`, {
    method: 'POST', headers: bearer(token), body: '{}',
  });
  assert.equal(followAfterUnblock.status, 200);
  const block = await fetch(`${base}/users/${target.id}/block`, {
    method: 'POST', headers: bearer(token), body: '{}',
  });
  assert.equal(block.status, 200);
});

test('管理者のBotトークンでは報告の閲覧と対応と直接モデレートができない', async (t) => {
  const db = new InMemoryAdapter();
  const service = new ModerationReportService({ dbAdapter: db });
  const admin = await db.createUser({ name: 'admin87', admin: true });
  const author = await db.createUser({ name: 'author87' });
  const reporter = await db.createUser({ name: 'reporter87' });
  const post = await db.createPost({ userId: author.id, content: 'reported 87' });
  const report = await service.createReport({
    reporterUserId: reporter.id,
    targetKind: 'post',
    targetId: post.id,
    description: 'check',
  });
  assert.equal(Number(report.assignedAdminId), Number(admin.id));
  const bot = await new BotTokenManager({ dbAdapter: db }).createBotToken(admin.id, { name: 'admin bot' });
  const base = await startApp(t, db, (app) => {
    app.locals.moderationReportService = service;
    app.use('/reports', require('./reports'));
  });

  for (const [method, path, body] of [
    ['GET', '/reports/assigned'],
    ['GET', '/reports/assigned/summary'],
    ['GET', `/reports/${report.id}`],
    ['PATCH', `/reports/${report.id}`, { status: 'closed' }],
    ['POST', `/reports/${report.id}/resolve`, { actions: {} }],
    ['POST', `/reports/${report.id}/undo`, {}],
    ['POST', '/reports/direct', { postId: post.id, actions: { deletePost: true } }],
  ]) {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: bearer(bot.token),
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    assert.equal(response.status, 403, `${method} ${path}`);
  }
  assert.equal((await service.getReportById(report.id)).status, 'assigned');
  assert.ok(await db.getPostById(post.id));

  const bySession = await fetch(`${base}/reports/assigned`, {
    headers: await sessionHeaders(db, admin.id),
  });
  assert.equal(bySession.status, 200);
  assert.equal((await bySession.json()).reports.length, 1);

  // Botからの報告作成は従来どおり使える。
  const secondPost = await db.createPost({ userId: author.id, content: 'bot report 87' });
  const created = await fetch(`${base}/reports`, {
    method: 'POST',
    headers: bearer(bot.token),
    body: JSON.stringify({ target_kind: 'post', target_id: secondPost.id, description: 'bot' }),
  });
  assert.equal(created.status, 201);
});

test('他人の通知は存在しない通知と区別できない', async (t) => {
  const db = new InMemoryAdapter();
  const owner = await db.createUser({ name: 'notice-owner87' });
  const other = await db.createUser({ name: 'notice-other87' });
  const notification = await db.createNotification({
    userId: owner.id, type: 'like', fromUserId: other.id,
  });
  const base = await startApp(t, db, (app) => {
    app.use('/notifications', require('./notifications'));
  });
  const headers = await sessionHeaders(db, other.id);

  for (const [method, suffix] of [['PUT', '/read'], ['PUT', '/clicked'], ['DELETE', '']]) {
    const existing = await fetch(`${base}/notifications/${notification.id}${suffix}`, {
      method, headers, body: method === 'PUT' ? '{}' : undefined,
    });
    const missing = await fetch(`${base}/notifications/999999${suffix}`, {
      method, headers, body: method === 'PUT' ? '{}' : undefined,
    });
    assert.equal(existing.status, 404, `${method} ${suffix}`);
    assert.equal(missing.status, 404, `${method} ${suffix}`);
    assert.deepEqual(await existing.json(), await missing.json());
  }
  assert.ok(await db.getNotificationById(notification.id));
});

test('読めないノートの削除は存在しないノートと区別できない', async (t) => {
  const db = new InMemoryAdapter();
  let nextUserId = 1;
  db._allocateUserId = () => nextUserId++;
  const author = await db.createUser({ name: 'note-author87' });
  const other = await db.createUser({ name: 'note-other87' });
  const post = await db.createPost({ userId: author.id, content: 'note target 87' });
  const note = await db.createNote({
    postId: post.id, userId: author.id, content: 'limited note 87', status: 'limited',
  });
  db.noteSelectionKeys = new Map([[other.id, 'unselected-viewer']]);
  const base = await startApp(t, db, (app) => {
    app.use(require('./notes'));
  });
  const headers = await sessionHeaders(db, other.id);

  const existing = await fetch(`${base}/notes/${note.id}`, { method: 'DELETE', headers });
  const missing = await fetch(`${base}/notes/999999`, { method: 'DELETE', headers });
  assert.equal(existing.status, 404);
  assert.equal(missing.status, 404);
  assert.deepEqual(await existing.json(), await missing.json());
  assert.ok(await db.getNote(note.id, author.id));
});

test('ユーザー検索は検索除外ユーザーを管理者以外へ出さない', async (t) => {
  const db = new InMemoryAdapter();
  const visible = await db.createUser({ name: 'searchable87 visible' });
  const shadow = await db.createUser({ name: 'searchable87 shadow' });
  const admin = await db.createUser({ name: 'search-admin87', admin: true });
  await db.setUserStatus(shadow.id, { shadow: true });
  const base = await startApp(t, db, (app) => {
    app.use('/users', createAppScopeGuard('users'), require('./users'));
  });

  const guest = await fetch(`${base}/users/search?q=searchable87`);
  assert.equal(guest.status, 200);
  assert.deepEqual((await guest.json()).users.map((user) => user.id), [visible.id]);

  const byAdmin = await fetch(`${base}/users/search?q=searchable87`, {
    headers: await sessionHeaders(db, admin.id),
  });
  assert.equal(byAdmin.status, 200);
  const adminUsers = (await byAdmin.json()).users;
  assert.deepEqual(adminUsers.map((user) => user.id), [visible.id, shadow.id].sort((a, b) => a - b));
  assert.equal(adminUsers.find((user) => user.id === shadow.id).shadow, true);

  // 内部用途の既定検索は従来どおり全件を対象にする。
  const internal = await db.searchUsers('searchable87', 20, 0);
  assert.deepEqual(internal.map((user) => user.id), [visible.id, shadow.id].sort((a, b) => a - b));
});
