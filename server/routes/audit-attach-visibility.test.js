'use strict';

// 添付の所有権と可視性の境界の検証。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const { validateAttachmentReferences } = require('../utils/attachments');
const { isDirectUploadKey } = require('../adapters/storage/safeStoragePath');
const { processDeletePostAction, processEditPostAction } = require('../services/PostActionProcessor');
const { ModerationReportService } = require('../services/ModerationReportService');
const { createGroupWithDefaultRoles } = require('../services/GroupService');
const { normalizeImageUpload } = require('../services/ImageUploadProcessor');
const { normalizePublicUrl } = require('../utils/nyaitterAddress');
const { generatePostOgpTags, renderDecoratedContentHtml } = require('../services/OgpService');
const { encodeOpaqueCursor, decodeOpaqueCursor } = require('../utils/signedCursor');
const timelineCacheManager = require('../utils/TimelineCacheManager');

test('本文データ付きでも他人の添付キーは受け付けない', async () => {
  assert.throws(
    () => validateAttachmentReferences([{
      id: 'evil1', type: 'image', data: 'QUJD',
      key: 'attachments/1/x.png', contentType: 'image/png',
    }], 2),
    /does not belong/,
  );
  const db = new InMemoryAdapter();
  const user = await db.createUser({ name: 'u' });
  const post = await db.createPost({ userId: user.id, content: 'hi' });
  const context = {
    db,
    storage: { upload: async () => ({ id: `attachments/${user.id}/up.txt` }), deleteMany: async () => {} },
    realtime: null,
    authRequest: { user: { id: user.id, tokenType: 'session' }, headers: {} },
  };
  await assert.rejects(
    processEditPostAction(context, {
      postId: post.id,
      userId: user.id,
      content: 'edited',
      attachments: [{
        id: 'evil1', type: 'image', data: 'QUJD',
        key: 'attachments/999/x.png', contentType: 'image/png',
      }],
    }),
    /does not belong/,
  );
});

test('投稿削除で消す添付は投稿者のものだけ', async () => {
  const db = new InMemoryAdapter();
  const user = await db.createUser({ name: 'u' });
  const post = await db.createPost({
    userId: user.id,
    content: 'hi',
    attachments: [
      { id: 'a1', key: `attachments/${user.id}/mine.webp`, type: 'image' },
      { id: 'a2', key: 'attachments/999/theirs.webp', type: 'image' },
      { id: 'a3', key: 'moderation-reports/1-abc/evidence.webp', type: 'image' },
    ],
  });
  const deleted = [];
  const context = {
    db,
    storage: { deleteMany: async (keys) => deleted.push(...keys) },
    realtime: null,
    authRequest: { user: { id: user.id, tokenType: 'session' }, headers: {} },
  };
  await processDeletePostAction(context, { postId: post.id, userId: user.id });
  assert.deepEqual(deleted, [`attachments/${user.id}/mine.webp`]);
});

test('トレンド集計に非公開と予約とマスクの投稿は入らない', async () => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'a' });
  await db.createPost({ userId: author.id, content: 'hidden #privleakxyz', lock: true });
  await db.createPost({ userId: author.id, content: 'masked #maskleakxyz', mask: true });
  await db.createPost({
    userId: author.id,
    content: 'sched #schedleakxyz',
    scheduledAt: new Date(Date.now() + 3600000).toISOString(),
  });
  await db.createPost({ userId: author.id, content: 'open #openwordxyz' });
  const result = await db.getTrendingHashtags(50, { detailed: true });
  const text = JSON.stringify(result);
  assert.equal(text.includes('privleakxyz'), false);
  assert.equal(text.includes('maskleakxyz'), false);
  assert.equal(text.includes('schedleakxyz'), false);
  assert.equal(text.includes('openwordxyz'), true);
});

test('マスク投稿の添付は共有表示に出ない', () => {
  const html = generatePostOgpTags({
    post: {
      id: 1, mask: true, age_rating: 0, content: 'secret',
      attachments: [{ id: 'a1', type: 'image', key: 'attachments/9/masked.webp', name: 'masked.webp' }],
    },
    author: { id: 2, name: 'A' },
    publicUrl: 'https://example.test',
  });
  assert.equal(html.includes('masked.webp'), false);
});

test('見られない投稿の通報は存在しない投稿と同じ応答になる', async () => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'a' });
  const reporter = await db.createUser({ name: 'r' });
  const post = await db.createPost({ userId: author.id, content: 'private', lock: true });
  const service = new ModerationReportService({ dbAdapter: db });
  for (const targetId of [post.id, 999999]) {
    await assert.rejects(
      service.createReport({
        reporterUserId: reporter.id, targetKind: 'post', targetId, description: 'x',
      }),
      (error) => error.statusCode === 404
        && error.message === '報告対象のポストが見つかりません',
    );
  }
});

test('公開リングに非公開と予約の投稿は入らない', () => {
  timelineCacheManager.clear();
  timelineCacheManager.onPostCreated({ id: 101, userId: 1, lock: true });
  timelineCacheManager.onPostCreated({
    id: 102, userId: 1, scheduledAt: new Date(Date.now() + 3600000).toISOString(),
  });
  timelineCacheManager.seedPublicRingBuffer([103]);
  timelineCacheManager.onPostCreated({ id: 104, userId: 1, content: 'open' });
  assert.equal(timelineCacheManager.publicRingSet.has(101), false);
  assert.equal(timelineCacheManager.publicRingSet.has(102), false);
  assert.equal(timelineCacheManager.publicRingSet.has(103), false);
  assert.equal(timelineCacheManager.publicRingSet.has(104), true);
  timelineCacheManager.updatePost({ id: 104, userId: 1, lock: true });
  assert.equal(timelineCacheManager.publicRingSet.has(104), false);
  timelineCacheManager.clear();
});

test('再開カーソルから候補の位置は読めない', () => {
  const cursor = encodeOpaqueCursor('pres1.', { c: '2026-12-12T00:00:00.000Z', i: 424242 });
  assert.equal(cursor.includes('424242'), false);
  assert.deepEqual(decodeOpaqueCursor('pres1.', cursor), {
    c: '2026-12-12T00:00:00.000Z', i: 424242,
  });
  assert.equal(decodeOpaqueCursor('pres1.', `${cursor}x`), null);
});

test('Host由来の公開URLで属性を抜けられない', () => {
  assert.equal(normalizePublicUrl('http://evil.example"onerror="alert(1)'), null);
  assert.equal(normalizePublicUrl('https://example.com:8443/sub'), 'https://example.com:8443/sub');
  const html = renderDecoratedContentHtml('_wave_', 'http://evil.example"onerror="alert(1)');
  assert.equal(html.includes('"onerror="alert(1)/emoji'), false);
  assert.equal(html.includes('&quot;onerror=&quot;'), true);
});

test('直接アップロード先は発行済みキーの形に限る', async () => {
  assert.equal(isDirectUploadKey('attachments/7/x.html', 7), false);
  assert.equal(isDirectUploadKey('attachments/7/sub/x.webp', 7), false);
  assert.equal(isDirectUploadKey('attachments/7/x.webp', 7), true);
  assert.equal(isDirectUploadKey('attachments/8/x.webp', 7), false);
  await assert.rejects(
    normalizeImageUpload({
      file: Buffer.from('<svg onload=alert(1)>'),
      fileName: 'x.webp',
      key: 'attachments/7/x.webp',
      contentType: 'text/plain',
    }),
    /Invalid or unsupported image data/,
  );
});

test('ブロック関係にあるグループモデレーターへ報告は割り当てられない', async () => {
  const db = new InMemoryAdapter();
  const owner = await db.createUser({ name: 'owner' });
  const author = await db.createUser({ name: 'author' });
  const reporter = await db.createUser({ name: 'reporter' });
  const group = await createGroupWithDefaultRoles(db, { ownerId: owner.id, name: 'g' });
  for (const user of [author, reporter]) {
    await db.createGroupMembership({
      groupId: group.id, userId: user.id, roleId: null, status: 'active',
    });
  }
  await db.updateUserProfile(author.id, { block: [owner.id] });
  const post = await db.createPost({ userId: author.id, content: 'group post', groupId: group.id });
  const service = new ModerationReportService({ dbAdapter: db });
  const report = await service.createReport({
    reporterUserId: reporter.id, targetKind: 'post', targetId: post.id, description: 'x',
  });
  assert.notEqual(Number(report.assignedAdminId), Number(owner.id));
  await assert.rejects(
    service.moderatePostDirectly({ adminId: owner.id, postId: post.id, actions: {} }),
    (error) => error.statusCode === 404,
  );
});
