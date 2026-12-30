'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const PostKeywordBackfillService = require('./PostKeywordBackfillService');
const { EXTRACTION_VERSION } = require('../utils/viewContent');

// 失敗し続ける最古の投稿が sweep の窓を占有し、後続の投稿が
// 永遠に対象にならない（head-of-line blocking）ことへの回帰テスト。
test('失敗が続く投稿が窓を塞いでも、後続の投稿が sweep で処理される', async () => {
  const posts = new Map();
  for (let id = 1; id <= 101; id += 1) {
    posts.set(id, { id, content: '', tags: [], genres: [], extraction_version: 0 });
  }
  const updated = [];
  const db = {
    async getStaleExtractionPostIds(version, limit) {
      return [...posts.values()]
        .filter((post) => (post.extraction_version || 0) < version)
        .sort((a, b) => a.id - b.id)
        .slice(0, limit)
        .map((post) => post.id);
    },
    async getPostById(id) { return posts.get(Number(id)) || null; },
    async updatePost(id, fields) {
      if (Number(id) <= 100) throw new Error('always fails');
      Object.assign(posts.get(Number(id)), fields);
      if (fields.extractionVersion) posts.get(Number(id)).extraction_version = fields.extractionVersion;
      updated.push(Number(id));
      return posts.get(Number(id));
    },
  };
  const jobs = [];
  const queue = {
    enqueue(name, job) { jobs.push(job); },
  };
  const service = new PostKeywordBackfillService({ postActionQueue: queue, failureRetryDelayMs: 60 * 1000 });

  const drain = async () => {
    while (jobs.length > 0) {
      const job = jobs.shift();
      try { await job(); } catch { /* キュー側で記録される失敗 */ }
    }
  };

  // 2回の sweep で最古の100件が2回ずつ失敗し、遅延対象になる。
  await service.sweep(db, { limit: 100 });
  await drain();
  await service.sweep(db, { limit: 100 });
  await drain();
  assert.deepEqual(updated, []);

  // 3回目の sweep では遅延分だけ窓が広がり、101件目が処理される。
  await service.sweep(db, { limit: 100 });
  await drain();
  assert.deepEqual(updated, [101]);
  assert.equal(posts.get(101).extraction_version, EXTRACTION_VERSION);
});

function makeHarness({ count, failureRetryDelayMs }) {
  const posts = new Map();
  for (let id = 1; id <= count; id += 1) {
    posts.set(id, { id, content: 'x', tags: [], genres: [], extraction_version: 0, alwaysFail: true });
  }
  const db = {
    async getStaleExtractionPostIds(version, limit) {
      return [...posts.values()]
        .filter((post) => (post.extraction_version || 0) < version)
        .sort((a, b) => a.id - b.id)
        .slice(0, limit)
        .map((post) => post.id);
    },
    async getPostById(id) { return posts.get(Number(id)) || null; },
    async updatePost(id, fields) {
      if (posts.get(Number(id))?.alwaysFail) throw new Error('always fails');
      Object.assign(posts.get(Number(id)), fields);
      if (fields.extractionVersion) posts.get(Number(id)).extraction_version = fields.extractionVersion;
      return posts.get(Number(id));
    },
  };
  const jobs = [];
  const queue = { enqueue(name, job) { jobs.push(job); } };
  const service = new PostKeywordBackfillService({ postActionQueue: queue, failureRetryDelayMs });
  const drain = async () => {
    while (jobs.length > 0) {
      const job = jobs.shift();
      try { await job(); } catch { /* キュー側で記録される失敗 */ }
    }
  };
  return { posts, db, service, drain };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 削除された投稿の失敗記録が、遅延の期限切れ後に sweep で掃除されること。
// 遅延が残っている間は消えない。
test('削除された投稿の失敗記録は遅延の期限切れ後に sweep で掃除される', async () => {
  const { posts, db, service, drain } = makeHarness({ count: 3, failureRetryDelayMs: 20 });
  await service.sweep(db, { limit: 100 });
  await drain();
  await service.sweep(db, { limit: 100 });
  await drain();
  assert.equal(service.failuresByPostId.size, 3);

  posts.clear();
  await service.sweep(db, { limit: 100 });
  await drain();
  assert.equal(service.failuresByPostId.size, 3);

  await sleep(40);
  await service.sweep(db, { limit: 100 });
  await drain();
  assert.equal(service.failuresByPostId.size, 0);
});

// 窓の外にある投稿の期限切れ記録は掃除され、窓の中の記録は残ること。
test('窓の外の期限切れ記録は掃除され、窓の中の記録は残る', async () => {
  const { db, service, drain } = makeHarness({ count: 101, failureRetryDelayMs: 20 });
  await service.sweep(db, { limit: 101 });
  await drain();
  await service.sweep(db, { limit: 101 });
  await drain();
  assert.equal(service.failuresByPostId.size, 101);

  await sleep(40);
  await service.sweep(db, { limit: 100 });
  await drain();
  assert.equal(service.failuresByPostId.has(101), false);
  assert.equal(service.failuresByPostId.size, 100);
});

// 通常フローで付け直された投稿の失敗記録が、表示時の enqueue で掃除されること。
test('付け直し済みの投稿の失敗記録は enqueue で掃除される', async () => {
  const { posts, db, service, drain } = makeHarness({ count: 1, failureRetryDelayMs: 60 * 1000 });
  await service.sweep(db, { limit: 100 });
  await drain();
  assert.equal(service.failuresByPostId.size, 1);

  const post = posts.get(1);
  post.extraction_version = EXTRACTION_VERSION;
  post.tagsGeneratedAt = new Date().toISOString();
  post.genres = ['日常'];
  // 補完済みの投稿は表示本文も埋まっている。view_content が無い行は
  // 130 の補填対象で、補完済みとしては扱わない。
  post.viewContent = 'x';
  post.view_content = 'x';
  assert.equal(service.enqueue(db, post), false);
  assert.equal(service.failuresByPostId.size, 0);
});

// 補完で tags/genres が変わったら、タイムラインキャッシュの古い複製も
// 編集フローと同じく失効・更新されること。補完前にキャッシュへ載った
// 投稿が、補完後も古い genres のまま返り続けないことへの回帰テスト。
test('補完後はタイムラインキャッシュに古い genres が残らない', async () => {
  const timelineCacheManager = require('../utils/TimelineCacheManager');
  const post = {
    id: 42, userId: 5, content: 'ゲームの話',
    tags: ['ゲーム'], genres: [],
    tagsGeneratedAt: new Date().toISOString(), extractionVersion: EXTRACTION_VERSION,
  };
  const db = {
    async getPostById(id) { return Number(id) === 42 ? post : null; },
    async updatePost(id, fields) { Object.assign(post, fields); return post; },
  };
  const jobs = [];
  const queue = { enqueue(name, job) { jobs.push(job); } };
  const service = new PostKeywordBackfillService({ postActionQueue: queue });

  timelineCacheManager.clear();
  timelineCacheManager.setPayload('tl:payload',
    { posts: [{ id: 42, userId: 5, tags: ['ゲーム'], genres: [] }], has_more: false, next_cursor: null },
    null, { mode: 'timeline', tab: 'foryou', viewerId: 7 });
  timelineCacheManager.setIds('tl:ids',
    { ids: [42], posts: [{ id: 42, userId: 5, tags: ['ゲーム'], genres: [] }], has_more: false, next_cursor: null },
    null, { mode: 'timeline', tab: 'foryou', viewerId: 7 });

  assert.equal(service.enqueue(db, post), true);
  while (jobs.length > 0) await jobs.shift()();
  assert.ok(post.genres.length > 0);

  // ペイロード型は丸ごと落とされ、ID型は新しい genres で上書きされる。
  assert.equal(timelineCacheManager.getPayload('tl:payload'), null);
  const idsEntry = timelineCacheManager.getIds('tl:ids');
  assert.deepEqual(idsEntry.posts[0].genres, post.genres);
  timelineCacheManager.clear();
});

test('抽出中に編集された投稿へ古い本文の主要語を書き込まない', async () => {
  const post = {
    id: 7, content: 'original content here', tags: [], genres: [],
    tagsGeneratedAt: null, extraction_version: 0,
  };
  const updateCalls = [];
  let fetchCount = 0;
  const db = {
    async getPostById(id) {
      if (Number(id) !== 7) return null;
      fetchCount += 1;
      // 再照合の読み直しでは、抽出の待ち時間に編集が入った後の行を返す。
      if (fetchCount >= 2) {
        post.content = 'edited content here';
        post.tags = ['edited'];
        post.genres = ['edited'];
        post.tagsGeneratedAt = new Date().toISOString();
        post.extraction_version = EXTRACTION_VERSION;
      }
      return post;
    },
    async updatePost(id, fields) {
      updateCalls.push(Number(id));
      Object.assign(post, fields);
      if (fields.extractionVersion) post.extraction_version = fields.extractionVersion;
      return post;
    },
  };
  const jobs = [];
  const queue = { enqueue(name, job) { jobs.push(job); } };
  const service = new PostKeywordBackfillService({ postActionQueue: queue });
  assert.equal(service.enqueueById(db, 7), true);
  while (jobs.length > 0) await jobs.shift()();
  assert.deepEqual(updateCalls, [], '古い本文の主要語で上書きしない');
  assert.deepEqual(post.tags, ['edited'], '編集側の主要語が残る');
});
