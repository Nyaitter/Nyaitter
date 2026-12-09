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
