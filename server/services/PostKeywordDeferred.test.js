'use strict';

// 辞書が未構築の間、投稿が辞書構築を待たずに保存され、
// キーワードが後追いの補完で付くことの回帰テスト。
// 辞書の状態はプロセス単位のため、このファイルの先頭で冷えた状態から始める。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const { processCreatePostAction } = require('./PostActionProcessor');
const PostKeywordBackfillService = require('./PostKeywordBackfillService');
const PostActionQueue = require('./PostActionQueue');
const { extractPostKeywords } = require('./PostKeywordService');
const { EXTRACTION_VERSION } = require('../utils/viewContent');

test('辞書未構築でも投稿は待たずに保存され、キーワードは後から付く', async () => {
  const db = new InMemoryAdapter();
  const queue = new PostActionQueue({ maxPendingJobs: 2000 });
  db.postKeywordBackfillService = new PostKeywordBackfillService({ postActionQueue: queue });
  const user = await db.createUser({ name: 'author' });
  const context = {
    db,
    storage: undefined,
    realtime: undefined,
    autoModerationService: undefined,
    authRequest: { user: { id: user.id }, headers: { cookie: '' } },
  };

  const startedAt = Date.now();
  const post = await processCreatePostAction(context, {
    content: '機械学習モデルの学習記録と豚骨スープのラーメン',
  });
  const elapsedMs = Date.now() - startedAt;
  assert.ok(post.id, '投稿が保存されること');
  assert.ok(elapsedMs < 2000, `辞書構築を待たないこと (${elapsedMs}ms)`);
  assert.deepEqual(post.tags, []);
  assert.equal(post.tagsGeneratedAt ?? null, null);
  assert.equal(Number(post.extractionVersion ?? post.extraction_version), 0);

  let stored = null;
  for (let i = 0; i < 200; i++) {
    stored = await db.getPostById(post.id);
    if (stored.tagsGeneratedAt) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(stored.tagsGeneratedAt, '補完で生成済みになること');
  assert.equal(Number(stored.extractionVersion ?? stored.extraction_version), EXTRACTION_VERSION);
  assert.ok(stored.tags.length > 0, 'キーワードが付くこと');
  queue.stop();
});

test('辞書構築後は defer 指定でもその場で抽出する', async () => {
  const tags = await extractPostKeywords('機械学習モデルの学習記録', {
    deferIfTokenizerNotReady: true,
  });
  assert.ok(Array.isArray(tags) && tags.length > 0);
});
