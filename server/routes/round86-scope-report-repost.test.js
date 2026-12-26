'use strict';

// 第86ラウンドC: 連携アプリの通知作成スコープ、自分のランキング順位の
// スコープ、見られないポストの報告、グループ・非公開ポストの
// リポストと引用の公開範囲の回帰テスト。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const { NyaitterAuthManager } = require('../services/auth/fixtures/nyaitterAuth');
const { createAppScopeGuard, requiredScopesFor } = require('../middleware/appScopeGuard');
const { ModerationReportService } = require('../services/ModerationReportService');
const { createGroupWithDefaultRoles } = require('../services/GroupService');
const { processCreatePostAction } = require('../services/PostActionProcessor');
const { canViewPost } = require('../utils/postVisibility');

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

async function makeAppToken(db, ownerId, appId, scopes, { stripProfile = false } = {}) {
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
  if (stripProfile) {
    const apps = await manager.getUserAuthorizedApps(ownerId, db);
    const app = apps.find((entry) => entry.app_id === appId);
    await manager.updateAuthorizedAppScopes(
      app.id, ownerId, [...scopes, 'continuous_access'], db,
    );
  }
  return exchanged.access_token;
}

function bearer(token) {
  return { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
}

test('通知の閲覧だけを許可した連携アプリは通知を作成できない', async (t) => {
  assert.deepEqual(
    requiredScopesFor('notifications', 'POST', '/'),
    ['notifications:write', 'write:notifications'],
  );
  assert.deepEqual(
    requiredScopesFor('notifications', 'POST', '/read-all'),
    ['notifications:read', 'read:notifications'],
  );

  const db = new InMemoryAdapter();
  const owner = await db.createUser({ name: 'owner86' });
  const recipient = await db.createUser({ name: 'recipient86' });
  const post = await db.createPost({
    userId: owner.id,
    content: `hello @${recipient.id}`,
  });
  const readToken = await makeAppToken(db, owner.id, 'app-notif-read-86', ['notifications:read']);
  const writeToken = await makeAppToken(db, owner.id, 'app-notif-write-86', ['notifications:write']);
  const base = await startApp(t, db, (app) => {
    app.use('/notifications', createAppScopeGuard('notifications'), require('./notifications'));
  });
  const body = JSON.stringify({
    recipient_id: recipient.id,
    type: 'mention',
    target: { kind: 'post', id: post.id },
  });

  const byRead = await fetch(`${base}/notifications`, {
    method: 'POST', headers: bearer(readToken), body,
  });
  assert.equal(byRead.status, 403);
  assert.equal((await db.getNotifications(recipient.id, 10, 0)).length, 0);

  const byWrite = await fetch(`${base}/notifications`, {
    method: 'POST', headers: bearer(writeToken), body,
  });
  assert.equal(byWrite.status, 200);
  assert.equal((await db.getNotifications(recipient.id, 10, 0)).length, 1);
});

test('プロフィール閲覧を許可していない連携アプリは自分の順位を取得できない', async (t) => {
  const db = new InMemoryAdapter();
  const owner = await db.createUser({ name: 'rank86' });
  const noProfileToken = await makeAppToken(
    db, owner.id, 'app-rank-none-86', ['notifications:read'], { stripProfile: true },
  );
  const profileToken = await makeAppToken(db, owner.id, 'app-rank-profile-86', ['profile:read']);
  const base = await startApp(t, db, (app) => {
    app.use('/ranking', require('./ranking'));
  });

  const denied = await fetch(`${base}/ranking/me`, { headers: bearer(noProfileToken) });
  assert.equal(denied.status, 403);
  const allowed = await fetch(`${base}/ranking/me`, { headers: bearer(profileToken) });
  assert.equal(allowed.status, 200);
  const bySession = await fetch(`${base}/ranking/me`, {
    headers: await sessionHeaders(db, owner.id),
  });
  assert.equal(bySession.status, 200);
});

async function reportSetup() {
  const db = new InMemoryAdapter();
  const service = new ModerationReportService({ dbAdapter: db });
  const admin = await db.createUser({ name: 'admin86', admin: true });
  const author = await db.createUser({ name: 'author86' });
  const reporter = await db.createUser({ name: 'reporter86' });
  return { db, service, admin, author, reporter };
}

test('見られないポストは報告できず、存在の有無も区別できない', async () => {
  const { db, service, author, reporter } = await reportSetup();
  const privatePost = await db.createPost({
    userId: author.id, content: 'private 86', lock: true,
  });
  const scheduledPost = await db.createPost({
    userId: author.id,
    content: 'scheduled 86',
    scheduledAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
  });
  const owner = await db.createUser({ name: 'group-owner86' });
  const group = await createGroupWithDefaultRoles(db, {
    ownerId: owner.id, name: 'group86', visibility: 'private',
  });
  await db.createGroupMembership({
    groupId: group.id, userId: author.id, roleId: null, status: 'active',
  });
  const groupPost = await db.createPost({
    userId: author.id, content: 'group 86', groupId: group.id,
  });

  for (const target of [privatePost, scheduledPost, groupPost]) {
    await assert.rejects(
      service.createReport({
        reporterUserId: reporter.id,
        targetKind: 'post',
        targetId: target.id,
        description: 'x',
      }),
      /報告対象のポストが見つかりません/,
    );
    assert.equal(await db.getOpenModerationReportByTarget('post', target.id), null);
  }
  await assert.rejects(
    service.createReport({
      reporterUserId: reporter.id,
      targetKind: 'post',
      targetId: 999999,
      description: 'x',
    }),
    /報告対象のポストが見つかりません/,
  );

  // グループの参加者はグループ内のポストを報告できる。
  await db.createGroupMembership({
    groupId: group.id, userId: reporter.id, roleId: null, status: 'active',
  });
  const groupReport = await service.createReport({
    reporterUserId: reporter.id,
    targetKind: 'post',
    targetId: groupPost.id,
    description: 'x',
  });
  assert.equal(groupReport.targetSnapshot.post.id, groupPost.id);
});

test('見られるポストと公開ポストの報告は従来どおりできる', async () => {
  const { db, service, author, reporter } = await reportSetup();
  const privatePost = await db.createPost({
    userId: author.id, content: 'private mutual 86', lock: true,
  });
  await db.toggleFollow(reporter.id, author.id);
  await db.toggleFollow(author.id, reporter.id);
  const mutualReport = await service.createReport({
    reporterUserId: reporter.id,
    targetKind: 'post',
    targetId: privatePost.id,
    description: 'x',
  });
  assert.equal(mutualReport.targetSnapshot.post.id, privatePost.id);

  // 作者にブロックされていても、公開ポストは報告できる。
  const blocker = await db.createUser({ name: 'blocker86' });
  await db.updateUserProfile(blocker.id, { block: [reporter.id] });
  const publicPost = await db.createPost({ userId: blocker.id, content: 'public 86' });
  const publicReport = await service.createReport({
    reporterUserId: reporter.id,
    targetKind: 'post',
    targetId: publicPost.id,
    description: 'x',
  });
  assert.equal(publicReport.targetSnapshot.post.id, publicPost.id);

  // 自動判定による報告は非公開ポストでも従来どおり作られる。
  const automodTarget = await db.createPost({
    userId: author.id, content: 'automod private 86', lock: true,
  });
  const automodReport = await service.createAutomodReport({
    postId: automodTarget.id, description: 'automod',
  });
  assert.equal(automodReport.targetSnapshot.post.id, automodTarget.id);
});

test('同じポストを後から報告しても最初の報告者は分からない', async (t) => {
  const { db, service, author, reporter } = await reportSetup();
  const second = await db.createUser({ name: 'second86' });
  const post = await db.createPost({ userId: author.id, content: 'reported 86' });
  const base = await startApp(t, db, (app) => {
    app.locals.moderationReportService = service;
    app.use('/reports', require('./reports'));
  });
  const body = JSON.stringify({
    target_kind: 'post', target_id: post.id, description: 'x',
  });
  const first = await fetch(`${base}/reports`, {
    method: 'POST', headers: await sessionHeaders(db, reporter.id), body,
  });
  assert.equal(first.status, 201);
  assert.equal((await first.json()).report.reporter_id, reporter.id);

  const coReport = await fetch(`${base}/reports`, {
    method: 'POST', headers: await sessionHeaders(db, second.id), body,
  });
  assert.equal(coReport.status, 201);
  assert.equal((await coReport.json()).report.reporter_id, second.id);
});

function postContext(db, userId) {
  return {
    db,
    storage: undefined,
    realtime: undefined,
    autoModerationService: undefined,
    authRequest: { user: { id: userId }, headers: { cookie: '' } },
  };
}

async function groupWithMembers(db, memberIds) {
  const owner = await db.createUser({ name: 'repost-group-owner86' });
  const group = await createGroupWithDefaultRoles(db, {
    ownerId: owner.id, name: 'repost-group86', visibility: 'private',
  });
  const roles = await db.getGroupRoles(group.id);
  const memberRole = roles.find((role) => role.name === 'member');
  for (const userId of memberIds) {
    await db.createGroupMembership({
      groupId: group.id,
      userId,
      roleId: memberRole?.id ?? null,
      status: 'active',
    });
  }
  return group;
}

test('グループ内のポストのリポストと引用はグループの外へ出ない', async () => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'group-author86' });
  const member = await db.createUser({ name: 'group-member86' });
  const outsider = await db.createUser({ name: 'group-outsider86' });
  const group = await groupWithMembers(db, [author.id, member.id]);
  const original = await db.createPost({
    userId: author.id, content: 'group secret 86', groupId: group.id,
  });

  const repost = await db.repostPost(member.id, original.id, original);
  assert.equal(String(repost.groupId ?? repost.group_id), String(group.id));
  assert.equal(await canViewPost(db, repost, outsider.id), false);
  assert.equal(await canViewPost(db, repost, null), false);
  assert.equal(await canViewPost(db, repost, member.id), true);

  const quote = await processCreatePostAction(postContext(db, member.id), {
    content: 'quote 86',
    repostTo: original.id,
  });
  assert.equal(String(quote.groupId ?? quote.group_id), String(group.id));
  assert.equal(await canViewPost(db, quote, outsider.id), false);
  assert.equal(await canViewPost(db, quote, member.id), true);

  const publicOriginal = await db.createPost({ userId: author.id, content: 'public 86' });
  const publicRepost = await processCreatePostAction(postContext(db, member.id), {
    content: '',
    repostTo: publicOriginal.id,
    groupId: group.id,
  });
  assert.equal(publicRepost.groupId ?? publicRepost.group_id ?? null, null);
});

test('非公開ポストのリポストと引用は非公開のままになる', async () => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'locked-author86' });
  await db.updateUserProfile(author.id, { settings: { lock: true } });
  const mutual = await db.createUser({ name: 'locked-mutual86' });
  const outsider = await db.createUser({ name: 'locked-outsider86' });
  await db.toggleFollow(mutual.id, author.id);
  await db.toggleFollow(author.id, mutual.id);
  const original = await db.createPost({ userId: author.id, content: 'locked 86' });

  const repost = await processCreatePostAction(postContext(db, mutual.id), {
    content: '',
    repostTo: original.id,
  });
  assert.equal(Boolean(repost.lock), true);
  assert.equal(await canViewPost(db, repost, outsider.id), false);
  assert.equal(await canViewPost(db, repost, null), false);

  const quote = await processCreatePostAction(postContext(db, mutual.id), {
    content: 'locked quote 86',
    repostTo: original.id,
  });
  assert.equal(Boolean(quote.lock), true);
  assert.equal(await canViewPost(db, quote, outsider.id), false);
  assert.equal(await canViewPost(db, quote, null), false);
});
