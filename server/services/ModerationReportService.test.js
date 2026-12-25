'use strict';

// グループ内のポストの報告はグループのモデレーターへ割り当て、
// サイトの管理者へは割り当てないことの検証。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const { ModerationReportService } = require('./ModerationReportService');
const { createGroupWithDefaultRoles } = require('./GroupService');
const config = require('../config');

// このファイルは v1 台帳の減点（信頼スコア）を検証する。
// TRUSTRANK_MODE=v2 の環境でも v1 の読み取りで確かめる。
config.reputation.v2.enabled = false;
config.reputation.v2.shadow = true;

async function setup() {
  const db = new InMemoryAdapter();
  const service = new ModerationReportService({ dbAdapter: db });
  const siteAdmin = await db.createUser({ name: 'site-admin', admin: true });
  const owner = await db.createUser({ name: 'owner' });
  const author = await db.createUser({ name: 'author' });
  const reporter = await db.createUser({ name: 'reporter' });
  const group = await createGroupWithDefaultRoles(db, { ownerId: owner.id, name: 'test group' });
  for (const user of [author, reporter]) {
    await db.createGroupMembership({
      groupId: group.id, userId: user.id, roleId: null, status: 'active',
    });
  }
  return { db, service, siteAdmin, owner, author, reporter, group };
}

test('グループ内のポストの報告はグループの所有者に割り当てられる', async () => {
  const { db, service, siteAdmin, owner, author, reporter, group } = await setup();
  const post = await db.createPost({ userId: author.id, content: 'group post', groupId: group.id });
  const report = await service.createReport({
    reporterUserId: reporter.id,
    targetKind: 'post',
    targetId: post.id,
    description: '問題のあるポストです',
  });
  assert.equal(report.status, 'assigned');
  assert.equal(Number(report.assignedAdminId), Number(owner.id));
  assert.notEqual(Number(report.assignedAdminId), Number(siteAdmin.id));
  assert.equal(report.targetSnapshot.post.groupId, group.id);
});

test('グループ外のポストの報告はサイトの管理者に割り当てられる', async () => {
  const { db, service, siteAdmin, author, reporter } = await setup();
  const post = await db.createPost({ userId: author.id, content: 'plain post' });
  const report = await service.createReport({
    reporterUserId: reporter.id,
    targetKind: 'post',
    targetId: post.id,
    description: '問題のあるポストです',
  });
  assert.equal(report.status, 'assigned');
  assert.equal(Number(report.assignedAdminId), Number(siteAdmin.id));
});

test('グループのモデレーターはワンクッションと理由を付けられる', async () => {
  const { db, service, owner, author, reporter, group } = await setup();
  const post = await db.createPost({ userId: author.id, content: 'group post', groupId: group.id });
  const report = await service.createReport({
    reporterUserId: reporter.id,
    targetKind: 'post',
    targetId: post.id,
    description: '問題のあるポストです',
  });
  const resolved = await service.resolveReport({
    reportId: report.id,
    adminId: owner.id,
    actions: { maskPost: true, maskReason: '暴力的' },
  });
  assert.equal(resolved.status, 'resolved');
  const after = await db.getPostById(post.id);
  assert.equal(Boolean(after.mask), true);
  assert.equal(after.mask_reason ?? after.maskReason, '暴力的');
});

test('グループのモデレーターはアカウントへの処分を実行できない', async () => {
  const { db, service, owner, author, reporter, group } = await setup();
  const post = await db.createPost({ userId: author.id, content: 'group post', groupId: group.id });
  const report = await service.createReport({
    reporterUserId: reporter.id,
    targetKind: 'post',
    targetId: post.id,
    description: '問題のあるポストです',
  });
  await assert.rejects(
    service.resolveReport({
      reportId: report.id,
      adminId: owner.id,
      actions: { freeze: true, freezeReason: '荒らし', targetUserId: author.id },
    }),
    /グループ内の報告では実行できない/,
  );
  const after = await service.getReportById(report.id);
  assert.equal(after.status, 'assigned');
});

async function trustScore(db, userId) {
  const profile = await db.getReputationProfile(userId);
  return profile?.trust?.score ?? 0;
}

test('報告の解決で報告者と対象者の信頼スコアは上がらない', async () => {
  {
    const { db, service, siteAdmin, author, reporter } = await setup();
    const post = await db.createPost({ userId: author.id, content: 'plain post' });
    const report = await service.createReport({
      reporterUserId: reporter.id,
      targetKind: 'post',
      targetId: post.id,
      description: '問題のあるポストです',
    });
    await service.resolveReport({
      reportId: report.id,
      adminId: siteAdmin.id,
      actions: { maskPost: true, maskReason: 'テスト' },
    });
    assert.equal(await trustScore(db, reporter.id), 0);
    assert.ok((await trustScore(db, author.id)) < 0);
  }
  {
    const { db, service, siteAdmin, author, reporter } = await setup();
    const post = await db.createPost({ userId: author.id, content: 'plain post' });
    const report = await service.createReport({
      reporterUserId: reporter.id,
      targetKind: 'post',
      targetId: post.id,
      description: '問題のあるポストです',
    });
    await service.resolveReport({ reportId: report.id, adminId: siteAdmin.id, actions: {} });
    assert.equal(await trustScore(db, reporter.id), 0);
    assert.equal(await trustScore(db, author.id), 0);
  }
  {
    const { db, service, siteAdmin, author, reporter } = await setup();
    const post = await db.createPost({ userId: author.id, content: 'plain post' });
    const report = await service.createReport({
      reporterUserId: reporter.id,
      targetKind: 'post',
      targetId: post.id,
      description: '問題のあるポストです',
    });
    await service.resolveReport({
      reportId: report.id,
      adminId: siteAdmin.id,
      actions: { falseReport: true, evidence: '根拠のない報告であることを確認しました' },
    });
    assert.equal(await trustScore(db, reporter.id), 0);
    assert.equal(await trustScore(db, author.id), 0);
  }
});

test('信頼スコアを得ているポストを処分しても対象者のスコアは上がらない', async () => {
  const { db, service, siteAdmin, author, reporter } = await setup();
  const ReputationService = require('./ReputationService');
  const post = await db.createPost({ userId: author.id, content: 'popular post' });
  await db.replaceReputationEvents(`post-trust:${post.id}`, [
    ReputationService.event('post', author.id, 'trust', 6.02, 0, '2026-11-01'),
  ]);
  const before = await trustScore(db, author.id);
  assert.ok(before > 0);
  const report = await service.createReport({
    reporterUserId: reporter.id,
    targetKind: 'post',
    targetId: post.id,
    description: '問題のあるポストです',
  });
  await service.resolveReport({
    reportId: report.id,
    adminId: siteAdmin.id,
    actions: { maskPost: true, maskReason: 'テスト' },
  });
  assert.ok((await trustScore(db, author.id)) < before);
});

test('同じポストへの複数の報告は1件に統合され、理由が一覧になる', async () => {
  const { db, service, author, reporter } = await setup();
  const reporter2 = await db.createUser({ name: 'reporter2' });
  const post = await db.createPost({ userId: author.id, content: 'plain post' });
  const first = await service.createReport({
    reporterUserId: reporter.id,
    targetKind: 'post',
    targetId: post.id,
    description: '理由その1です',
  });
  const second = await service.createReport({
    reporterUserId: reporter2.id,
    targetKind: 'post',
    targetId: post.id,
    description: '理由その2です',
  });
  assert.equal(second.id, first.id);
  const merged = await service.getReportById(first.id);
  assert.equal(merged.reports.length, 2);
  assert.deepEqual(merged.reports.map((entry) => entry.description), ['理由その1です', '理由その2です']);
  assert.deepEqual(merged.reports.map((entry) => entry.reporter_id), [reporter.id, reporter2.id]);

  const again = await service.createReport({
    reporterUserId: reporter.id,
    targetKind: 'post',
    targetId: post.id,
    description: '理由その1です',
  });
  assert.equal(again.id, first.id);
  assert.equal((await service.getReportById(first.id)).reports.length, 2);
});

test('統合された報告を処分しても対象者の減点は1件分だけ', async () => {
  const { db, service, siteAdmin, author, reporter } = await setup();
  const reporter2 = await db.createUser({ name: 'reporter2' });
  const post = await db.createPost({ userId: author.id, content: 'plain post' });
  const first = await service.createReport({
    reporterUserId: reporter.id,
    targetKind: 'post',
    targetId: post.id,
    description: '理由その1です',
  });
  await service.createReport({
    reporterUserId: reporter2.id,
    targetKind: 'post',
    targetId: post.id,
    description: '理由その2です',
  });
  await service.resolveReport({
    reportId: first.id,
    adminId: siteAdmin.id,
    actions: { maskPost: true, maskReason: 'テスト' },
  });
  assert.equal(await trustScore(db, author.id), -5);
});

test('完了したリクエストは削除されず、完了済みとして確認できる', async () => {
  const { db, service, siteAdmin, owner, author, reporter } = await setup();
  const post = await db.createPost({ userId: author.id, content: 'plain post' });
  const report = await service.createReport({
    reporterUserId: reporter.id,
    targetKind: 'post',
    targetId: post.id,
    description: '問題のあるポストです',
  });
  await service.resolveReport({
    reportId: report.id,
    adminId: siteAdmin.id,
    actions: { maskPost: true, maskReason: 'テスト' },
  });
  const kept = await service.getReportById(report.id);
  assert.equal(kept.status, 'resolved');
  const completed = await service.listReports({ status: 'resolved', adminId: siteAdmin.id });
  assert.ok(completed.some((entry) => entry.id === report.id));
  const active = await service.listReports({ status: 'assigned', adminId: siteAdmin.id });
  assert.ok(!active.some((entry) => entry.id === report.id));
  // 完了後は別の担当者が対応し直すことはできない。
  await assert.rejects(
    service.resolveReport({ reportId: report.id, adminId: owner.id, actions: {} }),
    /権限がありません/,
  );
  // 担当者本人が再び解決を呼んでも、結果は変わらない。
  await service.resolveReport({ reportId: report.id, adminId: siteAdmin.id, actions: {} });
  const after = await service.getReportById(report.id);
  assert.equal(after.status, 'resolved');
  assert.equal(after.resolution.actionTaken, true);
  assert.equal(Boolean((await db.getPostById(post.id)).mask), true);
});

test('Hubの絵文字セットを文字列IDのまま報告できる', async () => {
  const { db, service, siteAdmin, author, reporter } = await setup();
  await db.createHubEmojiSet({
    id: 'AbCdEfGh12345678',
    name: 'テストセット',
    summary: '概要です',
    ownerId: author.id,
    ownerName: author.name,
    creditSuffix: '',
    createdAt: 1700000000000,
    likedBy: [],
    emojis: [{ id: 'smile', name: 'スマイル', format: 'svg' }],
  });
  const report = await service.createReport({
    reporterUserId: reporter.id,
    targetKind: 'hub_emoji_set',
    targetId: 'AbCdEfGh12345678',
    description: '問題のある絵文字セットです',
  });
  assert.equal(report.status, 'assigned');
  assert.equal(Number(report.assignedAdminId), Number(siteAdmin.id));
  assert.equal(report.targetId, 'AbCdEfGh12345678');
  assert.equal(report.targetSnapshot.hubEmojiSet.name, 'テストセット');
  assert.equal(report.targetSnapshot.hubEmojiSet.summary, '概要です');
  assert.equal(report.targetSnapshot.hubEmojiSet.emojis[0].id, 'smile');
  assert.equal(Number(report.targetSnapshot.subjectUser.id), Number(author.id));
});

test('Hubのテーマを報告できる', async () => {
  const { db, service, author, reporter } = await setup();
  await db.createHubTheme({
    id: 'ThemeId123456789',
    name: 'テストテーマ',
    summary: 'テーマの概要です',
    ownerId: author.id,
    ownerName: author.name,
    creditSuffix: '',
    createdAt: 1700000000000,
    likedBy: [],
    colors: { primary_color: '#00aaff' },
  });
  const report = await service.createReport({
    reporterUserId: reporter.id,
    targetKind: 'hub_theme',
    targetId: 'ThemeId123456789',
    description: '問題のあるテーマです',
  });
  assert.equal(report.targetSnapshot.hubTheme.name, 'テストテーマ');
  assert.equal(report.targetSnapshot.hubTheme.colors.primary_color, '#00aaff');
  assert.equal(Number(report.targetSnapshot.subjectUser.id), Number(author.id));
});

test('自分のHubコンテンツと存在しないHubコンテンツは報告できない', async () => {
  const { db, service, author, reporter } = await setup();
  await db.createHubEmojiSet({
    id: 'OwnSet1234567890',
    name: '自分のセット',
    summary: '',
    ownerId: author.id,
    ownerName: author.name,
    creditSuffix: '',
    createdAt: 1700000000000,
    likedBy: [],
    emojis: [],
  });
  await assert.rejects(
    service.createReport({
      reporterUserId: author.id,
      targetKind: 'hub_emoji_set',
      targetId: 'OwnSet1234567890',
      description: '自分のセットです',
    }),
    /自分の絵文字セットは報告できません/,
  );
  await assert.rejects(
    service.createReport({
      reporterUserId: reporter.id,
      targetKind: 'hub_theme',
      targetId: 'NoSuchTheme12345',
      description: '存在しません',
    }),
    /報告対象のテーマが見つかりません/,
  );
});

test('Hubの報告は同じ対象への対応中の報告にまとめられる', async () => {
  const { db, service, author, reporter } = await setup();
  const other = await db.createUser({ name: 'other-reporter' });
  await db.createHubTheme({
    id: 'SharedTheme12345',
    name: '共有テーマ',
    summary: '',
    ownerId: author.id,
    ownerName: author.name,
    creditSuffix: '',
    createdAt: 1700000000000,
    likedBy: [],
    colors: {},
  });
  const first = await service.createReport({
    reporterUserId: reporter.id,
    targetKind: 'hub_theme',
    targetId: 'SharedTheme12345',
    description: '1件目の報告です',
  });
  const second = await service.createReport({
    reporterUserId: other.id,
    targetKind: 'hub_theme',
    targetId: 'SharedTheme12345',
    description: '2件目の報告です',
  });
  assert.equal(second.id, first.id);
  const merged = await service.getReportById(first.id);
  assert.equal(merged.reports.length, 2);
});

test('AutoMod報告は未処理の報告が100件を超えても重複作成されない', async () => {
  const { db, service, author, reporter } = await setup();
  const target = await db.createPost({ userId: author.id, content: 'automod target' });
  for (let i = 0; i < 150; i += 1) {
    const other = await db.createPost({ userId: author.id, content: `filler ${i}` });
    await db.createModerationReport({
      reporterUserId: reporter.id,
      targetKind: 'post',
      targetId: other.id,
      description: '未処理の報告',
      targetSnapshot: {},
      createdAt: new Date(Date.now() + i).toISOString(),
    });
  }
  const first = await service.createAutomodReport({ postId: target.id, description: 'automod: 判定理由' });
  const second = await service.createAutomodReport({ postId: target.id, description: 'automod: 判定理由' });
  assert.equal(second.id, first.id);
  const automodReports = [...db.moderationReports.values()]
    .filter((report) => Number(report.reporterUserId) === 0 && Number(report.targetId) === Number(target.id));
  assert.equal(automodReports.length, 1);
});

test('割当スイープは1件の失敗で止まらず、後続の報告が割り当てられる', async () => {
  const assignCalls = [];
  const report1 = { id: 1, status: 'pending', targetSnapshot: { post: { groupId: 55 } } };
  const report2 = { id: 2, status: 'pending', targetSnapshot: {} };
  const db = {
    async getModerationAdminWorkloads() { return [{ adminId: 9, activeCount: 0 }]; },
    async getUnassignedModerationReports() { return [report1, report2]; },
    async getOverdueModerationReports() { return []; },
    async getGroupById() { return { id: 55 }; },
    async getGroupMemberIdsWithPermission() { throw new Error('member fetch failed'); },
    async assignModerationReport(id, assignment) {
      assignCalls.push(id);
      return { id, status: 'assigned', assignedAdminId: assignment.adminId };
    },
    async getUserById(id) { return { id }; },
    async createNotification(data) { return data; },
    async createModLog() { return null; },
  };
  const service = new ModerationReportService({ dbAdapter: db });
  const assigned = await service.runAssignmentSweep();
  assert.deepEqual(assignCalls, [2]);
  assert.equal(assigned.length, 1);
  assert.equal(Number(assigned[0].id), 2);
});

test('報告時点のアタッチメントを複製し、元ポストの編集・削除後も保持する', async () => {
  const { db, author, reporter } = await setup();
  const files = new Map([[`attachments/${author.id}/photo.png`, Buffer.from('image-bytes')]]);
  const storage = {
    async copy(sourceKey, destinationKey) {
      if (!files.has(sourceKey)) throw new Error('missing');
      files.set(destinationKey, Buffer.from(files.get(sourceKey)));
      return { key: destinationKey, url: `/uploads/${destinationKey}` };
    },
    async delete(key) { files.delete(key); },
    async deleteMany(keys) { for (const key of keys) files.delete(key); },
  };
  const service = new ModerationReportService({ dbAdapter: db, storageAdapter: storage });
  const post = await db.createPost({
    userId: author.id,
    content: '画像付きポスト',
    attachments: [{ id: 'att1', key: `attachments/${author.id}/photo.png`, type: 'image', name: 'photo.png', width: 10, height: 10 }],
  });
  const report = await service.createReport({
    reporterUserId: reporter.id,
    targetKind: 'post',
    targetId: post.id,
    description: '画像を確認してください',
  });
  const copied = report.targetSnapshot.post.attachments[0];
  assert.match(copied.key, /^moderation-reports\//);
  assert.equal(report.targetSnapshot.post.userid, author.id);
  assert.equal(report.targetSnapshot.post.created_at, report.targetSnapshot.post.createdAt);
  assert.equal(report.targetSnapshot.post.author.id, author.id);

  await db.updatePost(post.id, { content: '編集後', attachments: [] });
  files.delete(`attachments/${author.id}/photo.png`);
  await db.adminDeletePost(post.id);

  const stored = await service.getReportById(report.id);
  assert.equal(stored.targetSnapshot.post.content, '画像付きポスト');
  assert.equal(stored.targetSnapshot.post.attachments[0].key, copied.key);
  assert.equal(files.get(copied.key).toString(), 'image-bytes');
});

test('自分のポストは既存の報告へ相乗りしても報告できない', async () => {
  const { db, service, author, reporter } = await setup();
  const post = await db.createPost({ userId: author.id, content: 'plain post' });
  const report = await service.createReport({
    reporterUserId: reporter.id,
    targetKind: 'post',
    targetId: post.id,
    description: '問題のあるポストです',
  });
  await assert.rejects(
    service.createReport({
      reporterUserId: author.id,
      targetKind: 'post',
      targetId: post.id,
      description: '自分のポストです',
    }),
    /自分のポストは報告できません/,
  );
  const stored = await service.getReportById(report.id);
  assert.deepEqual(
    (stored.targetSnapshot.reports || []).map((entry) => entry.reporter_id),
    [reporter.id],
  );
});

test('グループモデレーターの取得は一括取得で済み、凍結中は除かれる', async () => {
  let batchCalls = 0;
  let singleCalls = 0;
  const db = {
    async getGroupById() { return { id: 'g1' }; },
    async getGroupMemberIdsWithPermission() { return [11, 12, 13]; },
    async getUsersByIds(ids) {
      batchCalls += 1;
      return ids.map((id) => ({ id, freeze: id === 12 }));
    },
    async getUserById(id) { singleCalls += 1; return { id }; },
  };
  const service = new ModerationReportService({ dbAdapter: db });
  assert.deepEqual(await service._groupModeratorIds('g1'), [11, 13]);
  assert.equal(batchCalls, 1);
  assert.equal(singleCalls, 0);
});

test('割当スイープは同一グループのモデレーターと負荷を繰り返し取得しない', async () => {
  const counts = { group: 0, members: 0, users: 0, loads: 0 };
  const reports = [1, 2, 3].map((id) => ({
    id,
    status: 'pending',
    targetId: 100 + id,
    targetSnapshot: { post: { id: 100 + id, userId: 99, groupId: 'g1' } },
  }));
  const db = {
    async getModerationAdminWorkloads() { return []; },
    async getUnassignedModerationReports() { return reports; },
    async getOverdueModerationReports() { return []; },
    async getGroupById() { counts.group += 1; return { id: 'g1' }; },
    async getPostById(id) { return { id, userId: 99, groupId: 'g1' }; },
    async getUserGroupIds() { return ['g1']; },
    async getGroupMemberIdsWithPermission() { counts.members += 1; return [11, 12]; },
    async getUsersByIds(ids) { counts.users += 1; return ids.map((id) => ({ id })); },
    async countModerationReportsForAdmin() { counts.loads += 1; return 0; },
    async assignModerationReport(id, assignment) {
      return { id, status: 'assigned', assignedAdminId: assignment.adminId };
    },
    async createNotification(data) { return data; },
    async createModLog() { return null; },
  };
  const service = new ModerationReportService({ dbAdapter: db });
  const assigned = await service.runAssignmentSweep();
  assert.equal(assigned.length, 3);
  // 負荷は割当のたびにローカル加算されるため、3件は2人に2対1で分散する。
  const perAdmin = [11, 12].map((id) => assigned.filter((report) => report.assignedAdminId === id).length);
  assert.deepEqual(perAdmin.sort(), [1, 2]);
  assert.deepEqual(counts, { group: 1, members: 1, users: 3, loads: 2 });
});

test('管理者を外された担当者の対応は 403 になり、別の管理者へ振り直される', async () => {
  const { db, service, siteAdmin, author, reporter } = await setup();
  const siteAdmin2 = await db.createUser({ name: 'site-admin-2', admin: true });
  const post = await db.createPost({ userId: author.id, content: 'plain post' });
  const report = await service.createReport({
    reporterUserId: reporter.id,
    targetKind: 'post',
    targetId: post.id,
    description: '問題のあるポストです',
  });
  const handlerId = Number(report.assignedAdminId);
  const otherId = handlerId === Number(siteAdmin.id) ? Number(siteAdmin2.id) : Number(siteAdmin.id);
  db.users.get(handlerId).admin = false;
  await assert.rejects(
    service.resolveReport({ reportId: report.id, adminId: handlerId, actions: { maskPost: true, maskReason: '暴力的' } }),
    (err) => err.statusCode === 403 && /資格/.test(err.message),
  );
  const after = await db.getModerationReportById(report.id);
  assert.equal(after.status, 'assigned');
  assert.equal(Number(after.assignedAdminId), otherId);
  const resolved = await service.resolveReport({
    reportId: report.id, adminId: otherId, actions: { maskPost: true, maskReason: '暴力的' },
  });
  assert.equal(resolved.status, 'resolved');
});

test('グループのモデレーターを外された担当者の対応は 403 になり、別のモデレーターへ振り直される', async () => {
  const { db, service, owner, author, reporter, group } = await setup();
  // 所有者は役割に関わらず常にモデレーターのため、降格の対象は所有者以外にする。
  const mods = [];
  for (const name of ['group-mod-96a', 'group-mod-96b']) {
    const mod = await db.createUser({ name });
    const roles = await db.getGroupRoles(group.id);
    const adminRole = roles.find((role) => role.name === 'admin');
    await db.createGroupMembership({ groupId: group.id, userId: mod.id, roleId: adminRole.id, status: 'active' });
    mods.push(mod);
  }
  // 所有者を投稿者にすると利害で除外され、報告はモデレーターへ割り当てられる。
  const post = await db.createPost({ userId: owner.id, content: 'group post', groupId: group.id });
  const report = await service.createReport({
    reporterUserId: reporter.id,
    targetKind: 'post',
    targetId: post.id,
    description: '問題のあるポストです',
  });
  const handlerId = Number(report.assignedAdminId);
  assert.ok(mods.some((mod) => Number(mod.id) === handlerId));
  const otherId = Number(mods.find((mod) => Number(mod.id) !== handlerId).id);
  await db.updateGroupMembership(group.id, handlerId, { roleId: null });
  await assert.rejects(
    service.resolveReport({ reportId: report.id, adminId: handlerId, actions: { maskPost: true, maskReason: '暴力的' } }),
    (err) => err.statusCode === 403 && /資格/.test(err.message),
  );
  const after = await db.getModerationReportById(report.id);
  assert.equal(after.status, 'assigned');
  assert.equal(Number(after.assignedAdminId), otherId);
  const resolved = await service.resolveReport({
    reportId: report.id, adminId: otherId, actions: { maskPost: true, maskReason: '暴力的' },
  });
  assert.equal(resolved.status, 'resolved');
});

test('資格を失った担当者の対応取り消しは 403 になる', async () => {
  const { db, service, owner, author, reporter, group } = await setup();
  const mod = await db.createUser({ name: 'group-mod-undo-96' });
  const roles = await db.getGroupRoles(group.id);
  const adminRole = roles.find((role) => role.name === 'admin');
  await db.createGroupMembership({ groupId: group.id, userId: mod.id, roleId: adminRole.id, status: 'active' });
  const post = await db.createPost({ userId: owner.id, content: 'group post', groupId: group.id });
  const report = await service.createReport({
    reporterUserId: reporter.id,
    targetKind: 'post',
    targetId: post.id,
    description: '問題のあるポストです',
  });
  assert.equal(Number(report.assignedAdminId), Number(mod.id));
  await service.resolveReport({
    reportId: report.id,
    adminId: mod.id,
    actions: { maskPost: true, maskReason: '暴力的' },
  });
  await db.updateGroupMembership(group.id, mod.id, { roleId: null });
  await assert.rejects(
    service.undoResolution({ reportId: report.id, adminId: mod.id }),
    (err) => err.statusCode === 403 && /資格/.test(err.message),
  );
  const after = await db.getModerationReportById(report.id);
  assert.equal(after.status, 'resolved');
});

function apologyNotifications(db, userId) {
  return [...db.notificationsById.values()].filter((n) => n.userId === userId && String(n.message || '').includes('見直した結果'));
}

test('取り消しは後から別の理由でマスクし直されたポストを解かない', async () => {
  const { db, service, siteAdmin, author, reporter } = await setup();
  const post = await db.createPost({ userId: author.id, content: 'plain post' });
  const report = await service.createReport({
    reporterUserId: reporter.id, targetKind: 'post', targetId: post.id, description: '問題のあるポストです',
  });
  await service.resolveReport({
    reportId: report.id, adminId: siteAdmin.id, actions: { maskPost: true, maskReason: '最初の理由' },
  });
  assert.equal((await db.getPostById(post.id)).mask, true);
  // 別の対応で同じポストが別の理由でマスクし直された。
  await db.updatePost(post.id, { mask: true, mask_reason: '別の理由', maskReason: '別の理由' });
  const undone = await service.undoResolution({ reportId: report.id, adminId: siteAdmin.id });
  assert.equal(undone.resolution.undone.actions.maskPost, false);
  const after = await db.getPostById(post.id);
  assert.equal(after.mask, true);
  assert.equal(after.mask_reason, '別の理由');
  // 実際に解いたものがないため謝罪通知は出ない。
  assert.equal(apologyNotifications(db, author.id).length, 0);
});

test('取り消しは理由が変わっていないマスクだけを解く', async () => {
  const { db, service, siteAdmin, author, reporter } = await setup();
  const post = await db.createPost({ userId: author.id, content: 'plain post' });
  const report = await service.createReport({
    reporterUserId: reporter.id, targetKind: 'post', targetId: post.id, description: '問題のあるポストです',
  });
  await service.resolveReport({
    reportId: report.id, adminId: siteAdmin.id, actions: { maskPost: true, maskReason: '最初の理由' },
  });
  const undone = await service.undoResolution({ reportId: report.id, adminId: siteAdmin.id });
  assert.equal(undone.resolution.undone.actions.maskPost, true);
  const after = await db.getPostById(post.id);
  assert.equal(after.mask, false);
  assert.equal(apologyNotifications(db, author.id).length, 1);
});

test('取り消しは後から別の理由で凍結し直されたアカウントを解かない', async () => {
  const { db, service, siteAdmin, author, reporter } = await setup();
  const report = await service.createReport({
    reporterUserId: reporter.id, targetKind: 'user', targetId: author.id, description: '問題のあるユーザーです',
  });
  await service.resolveReport({
    reportId: report.id, adminId: siteAdmin.id,
    actions: { freeze: true, freezeReason: '最初の理由', targetUserId: author.id },
  });
  assert.equal((await db.getUserById(author.id)).freeze, '最初の理由');
  await db.updateUserProfile(author.id, { freeze: '別の理由' });
  const undone = await service.undoResolution({ reportId: report.id, adminId: siteAdmin.id });
  assert.equal(undone.resolution.undone.actions.freeze, false);
  assert.equal((await db.getUserById(author.id)).freeze, '別の理由');
  assert.equal(apologyNotifications(db, author.id).length, 0);
});

test('取り消しは本人が表示名を変えた後では元の表示名に戻さない', async () => {
  const { db, service, siteAdmin, author, reporter } = await setup();
  const report = await service.createReport({
    reporterUserId: reporter.id, targetKind: 'user', targetId: author.id, description: '問題のあるユーザーです',
  });
  await service.resolveReport({
    reportId: report.id, adminId: siteAdmin.id,
    actions: { resetDisplayName: true, targetUserId: author.id },
  });
  assert.equal((await db.getUserById(author.id)).name, '');
  await db.updateUserProfile(author.id, { name: '新しい名前' });
  const undone = await service.undoResolution({ reportId: report.id, adminId: siteAdmin.id });
  assert.equal(undone.resolution.undone.actions.resetDisplayName, false);
  assert.equal((await db.getUserById(author.id)).name, '新しい名前');
});

test('異議申し立ての承認は後から別の理由で凍結し直されていたら解かない', async () => {
  const { db, service, siteAdmin, author } = await setup();
  await db.updateUserProfile(author.id, { freeze: '最初の理由' });
  const appeal = await service.createFreezeAppeal({ userId: author.id, description: '凍結を解除してください' });
  await db.updateUserProfile(author.id, { freeze: '別の理由' });
  const resolved = await service.resolveFreezeAppeal({ reportId: appeal.id, adminId: siteAdmin.id, decision: 'approved' });
  assert.equal(resolved.resolution.appealDecision, 'approved');
  assert.equal((await db.getUserById(author.id)).freeze, '別の理由');
});

test('異議申し立ての承認は申し立て時の凍結のままなら解く', async () => {
  const { db, service, siteAdmin, author } = await setup();
  await db.updateUserProfile(author.id, { freeze: '最初の理由' });
  const appeal = await service.createFreezeAppeal({ userId: author.id, description: '凍結を解除してください' });
  const resolved = await service.resolveFreezeAppeal({ reportId: appeal.id, adminId: siteAdmin.id, decision: 'approved' });
  assert.equal(resolved.resolution.appealDecision, 'approved');
  assert.equal((await db.getUserById(author.id)).freeze, null);
});

test('通報スナップショットに検索除外状態と凍結理由は入らない', async () => {
  const { service, db, group, owner, author, reporter } = await setup();
  const authorRow = db.users.get(Number(author.id));
  authorRow.shadow = true;
  authorRow.freeze = '凍結理由';
  const post = await db.createPost({ userId: author.id, content: '問題投稿', groupId: group.id });
  const report = await service.createReport({
    reporterId: reporter.id, targetKind: 'post', targetId: post.id, reason: '攻撃的',
  });
  assert.equal(report.targetSnapshot.post.author.shadow, undefined);
  assert.equal(report.targetSnapshot.post.author.freeze, undefined);
  const subjectUser = report.targetSnapshot.subjectUser;
  assert.equal(subjectUser.shadow, undefined);
  assert.equal(subjectUser.freeze, undefined);
});

test('通報スナップショットはユーザー対象でも検索除外状態と凍結理由を出さない', async () => {
  const { service, db, author, reporter } = await setup();
  const authorRow = db.users.get(Number(author.id));
  authorRow.shadow = true;
  authorRow.freeze = '凍結理由';
  const report = await service.createReport({
    reporterId: reporter.id, targetKind: 'user', targetId: author.id, reason: 'なりすまし',
  });
  assert.equal(report.targetSnapshot.subjectUser.shadow, undefined);
  assert.equal(report.targetSnapshot.subjectUser.freeze, undefined);
});

test('二重の取り消しは直列化され謝罪は一度だけ送られる', async () => {
  const { service, db, group, owner, author, reporter } = await setup();
  const post = await db.createPost({ userId: author.id, content: '対象投稿', groupId: group.id });
  const report = await service.createReport({
    reporterUserId: reporter.id, targetKind: 'post', targetId: post.id, description: '攻撃的',
  });
  await service.resolveReport({
    reportId: report.id, adminId: owner.id, actions: { maskPost: true, maskReason: '暴力的' },
  });
  const outcomes = await Promise.allSettled([
    service.undoResolution({ reportId: report.id, adminId: owner.id }),
    service.undoResolution({ reportId: report.id, adminId: owner.id }),
  ]);
  assert.equal(outcomes.filter((o) => o.status === 'fulfilled').length, 1);
  const rejected = outcomes.find((o) => o.status === 'rejected');
  assert.match(rejected.reason.message, /既に取り消されています/);
  const updated = await db.getModerationReportById(report.id);
  assert.equal(updated.resolution.undone.by, Number(owner.id));
  const notifications = await db.getNotifications(author.id, 100, 0);
  const apologies = notifications.filter((n) => n.type === 'moderation_action'
    && String(n.message || '').includes('取り消しました'));
  assert.equal(apologies.length, 1);
});
