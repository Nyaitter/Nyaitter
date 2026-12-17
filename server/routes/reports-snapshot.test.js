'use strict';

// 報告スナップショットの表示時フィルタの回帰テスト。
// 過去のスナップショットに残る検索除外状態と凍結理由は、サイト管理者以外へは出ない。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const { ModerationReportService } = require('../services/ModerationReportService');
const { createGroupWithDefaultRoles } = require('../services/GroupService');
const reportsRouter = require('./reports');

async function setup(t) {
  const db = new InMemoryAdapter();
  const service = new ModerationReportService({ dbAdapter: db });
  const siteAdmin = await db.createUser({ name: 'site-admin', admin: true });
  const owner = await db.createUser({ name: 'owner' });
  const author = await db.createUser({ name: 'author' });
  const reporter = await db.createUser({ name: 'reporter' });
  const ownerGroup = await createGroupWithDefaultRoles(db, { ownerId: owner.id, name: 'owner group' });
  const adminGroup = await createGroupWithDefaultRoles(db, { ownerId: siteAdmin.id, name: 'admin group' });
  for (const user of [author, reporter]) {
    await db.createGroupMembership({ groupId: ownerGroup.id, userId: user.id, roleId: null, status: 'active' });
    await db.createGroupMembership({ groupId: adminGroup.id, userId: user.id, roleId: null, status: 'active' });
  }

  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.locals.moderationReportService = service;
  app.use('/reports', reportsRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const sessions = new SessionManager({ dbAdapter: db });
  const headersFor = async (userId) => {
    const session = await sessions.createSession(userId, {});
    return { authorization: `Bearer ${session.token}` };
  };
  return { db, service, siteAdmin, owner, author, reporter, ownerGroup, adminGroup, base, headersFor };
}

async function legacyReport(setupData, group, viewerHeaders) {
  const { db, service, reporter, author, base } = setupData;
  const post = await db.createPost({ userId: author.id, content: 'legacy post', groupId: group.id });
  const report = await service.createReport({
    reporterUserId: reporter.id, targetKind: 'post', targetId: post.id, description: '問題のあるポストです',
  });
  // 過去分を模して、検索除外状態と凍結理由をスナップショットへ直接入れる。
  const snapshot = JSON.parse(JSON.stringify(report.targetSnapshot));
  snapshot.post.author.shadow = true;
  snapshot.post.author.freeze = '凍結理由';
  snapshot.subjectUser.shadow = true;
  snapshot.subjectUser.freeze = '凍結理由';
  await db.updateModerationReportSnapshot(report.id, snapshot);
  const res = await fetch(`${base}/reports/${report.id}`, { headers: viewerHeaders });
  assert.equal(res.status, 200, await res.clone().text());
  return (await res.json()).report;
}

test('グループモデレーターへの通報詳細では過去分の検索除外状態と凍結理由が出ない', async (t) => {
  const data = await setup(t);
  const headers = await data.headersFor(data.owner.id);
  const report = await legacyReport(data, data.ownerGroup, headers);
  assert.equal(report.target_snapshot.post.author.shadow, undefined);
  assert.equal(report.target_snapshot.post.author.freeze, undefined);
  assert.equal(report.target_snapshot.subjectUser.shadow, undefined);
  assert.equal(report.target_snapshot.subjectUser.freeze, undefined);
  const result = await fetch(`${data.base}/reports/${report.id}/resolve`, {
    method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: '{}',
  });
  assert.equal(result.status, 200);
  const resolved = (await result.json()).report;
  assert.equal(resolved.targetSnapshot.post.author.shadow, undefined);
  assert.equal(resolved.targetSnapshot.subjectUser.freeze, undefined);
});

test('サイト管理者への通報詳細では過去分の検索除外状態と凍結理由が出る', async (t) => {
  const data = await setup(t);
  const report = await legacyReport(data, data.adminGroup, await data.headersFor(data.siteAdmin.id));
  assert.equal(report.target_snapshot.post.author.shadow, true);
  assert.equal(report.target_snapshot.post.author.freeze, '凍結理由');
  assert.equal(report.target_snapshot.subjectUser.shadow, true);
  assert.equal(report.target_snapshot.subjectUser.freeze, '凍結理由');
});

test('グループ担当の詳細・一覧・集計は現在の所属権限を反映する', async (t) => {
  const data = await setup(t);
  const { base, db, owner, ownerGroup, author, headersFor, service, reporter } = data;
  const moderator = await db.createUser({ name: 'moderator' });
  const roles = await db.getGroupRoles(ownerGroup.id);
  const adminRole = roles.find((role) => role.name === 'admin');
  const memberRole = roles.find((role) => role.name === 'member');
  await db.createGroupMembership({ groupId: ownerGroup.id, userId: moderator.id, roleId: adminRole.id, status: 'active' });
  const post = await db.createPost({ userId: author.id, content: 'group post', groupId: ownerGroup.id });
  const report = await service.createReport({ reporterUserId: reporter.id, targetKind: 'post', targetId: post.id });
  await db.assignModerationReport(report.id, { adminId: moderator.id, groupModerator: true });
  const headers = await headersFor(moderator.id);

  assert.equal((await fetch(`${base}/reports/${report.id}`, { headers })).status, 200);
  const listBefore = await (await fetch(`${base}/reports/assigned`, { headers })).json();
  assert.deepEqual(listBefore.reports.map((row) => row.id), [report.id]);
  const countsBefore = await (await fetch(`${base}/reports/assigned/summary`, { headers })).json();
  assert.equal(countsBefore.summary.by_group[ownerGroup.id], 1);

  await db.updateGroupMembership(ownerGroup.id, moderator.id, { roleId: memberRole.id });
  const detail = await fetch(`${base}/reports/${report.id}`, { headers });
  assert.equal(detail.status, 403);
  const list = await (await fetch(`${base}/reports/assigned`, { headers })).json();
  assert.deepEqual(list.reports, []);
  const counts = await (await fetch(`${base}/reports/assigned/summary`, { headers })).json();
  assert.deepEqual(counts.summary, { total: 0, by_target_kind: {}, by_group: {} });
  const ownerHeaders = await headersFor(owner.id);
  assert.equal((await fetch(`${base}/reports/${report.id}`, { headers: ownerHeaders })).status, 403);
});

test('グループ通報は、担当者に見える関連投稿と対象の証拠だけを表示する', async (t) => {
  const data = await setup(t);
  const { db, author, owner, reporter, ownerGroup, adminGroup, service, base, headersFor } = data;
  const publicPost = await db.createPost({ userId: author.id, content: 'public context' });
  const otherPost = await db.createPost({ userId: author.id, content: 'other group context', groupId: adminGroup.id });
  const target = await db.createPost({
    userId: author.id, content: 'evidence', groupId: ownerGroup.id,
    replyTo: publicPost.id, repostTo: otherPost.id,
  });
  const report = await service.createReport({ reporterUserId: reporter.id, targetKind: 'post', targetId: target.id });
  const headers = await headersFor(owner.id);
  const detail = await fetch(`${base}/reports/${report.id}`, { headers });
  assert.equal(detail.status, 200);
  const evidence = (await detail.json()).report.target_snapshot.post;
  assert.equal(evidence.content, 'evidence');
  assert.equal(evidence.reply_to_post.id, publicPost.id);
  assert.equal(evidence.repost_to, null);
  assert.equal(evidence.reposted_post, null);
  assert.equal((await service.getReportById(report.id)).targetSnapshot.post.reposted_post.id, otherPost.id);
});
