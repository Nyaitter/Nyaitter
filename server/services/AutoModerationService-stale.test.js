'use strict';

// 分類中に編集された投稿へ古い判定を適用しないことの回帰テスト。
// 分類が終わった時点で本文が変わっていれば、対象年齢も含めて適用しない。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const { AutoModerationService } = require('./AutoModerationService');

async function waitForIdle(service, timeoutMs = 5000) {
  const start = Date.now();
  for (;;) {
    if (service.activeCount === 0 && service.queueHead >= service.queue.length) return;
    if (Date.now() - start > timeoutMs) throw new Error('automod did not finish');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test('分類中に編集された投稿へ古い判定を適用しない', async (t) => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'author' });
  const post = await db.createPost({ userId: author.id, content: 'harmful original content' });
  const service = new AutoModerationService({
    dbAdapter: db,
    storageAdapter: {},
    moderationConfig: { mode: 'v2', enabled: true, toolCall: false, actions: true, ageRatingActions: true },
    aiService: {
      generate: async () => {
        // 分類中に投稿者が本文を無害な内容へ編集する。
        await db.updatePost(post.id, { content: 'harmless edited content', viewContent: 'harmless edited content' });
        return { choices: [{ message: { content: '<high><age:18><reason>Sexual content: explicit depiction</reason>' } }] };
      },
    },
  });
  t.after(() => service.stop());
  assert.equal(service.enqueue(post), true);
  await waitForIdle(service);
  const current = await db.getPostById(post.id);
  assert.equal(current.content, 'harmless edited content');
  assert.equal(Boolean(current.mask), false, '古い判定でワンクッションは付かない');
  assert.equal(Boolean(current.lock), false, '古い判定で限定公開にならない');
  assert.equal(Number(current.age_rating ?? current.ageRating ?? 0), 0, '古い判定で対象年齢は付かない');
});
