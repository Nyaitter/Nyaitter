'use strict';

// 年齢制限で非表示になる投稿が、本文以外の経路から漏れないことの回帰テスト。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const config = require('../config');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const usersRouter = require('./users');
const postsRouter = require('./posts');
const { canViewPost, filterViewablePosts } = require('../utils/postVisibility');
const { generatePostOgpTags, generatePostHtml } = require('../services/OgpService');
const { startPollExpirationScheduler } = require('../services/PollExpirationScheduler');
const PostKeywordBackfillService = require('../services/PostKeywordBackfillService');
const { serializePost, clearImmutablePostCache } = require('../utils/serialize');
const { EXTRACTION_VERSION } = require('../utils/viewContent');

async function withAgeFeatures(fn) {
  const previous = config.autoMod.mode;
  config.autoMod.mode = 'v2';
  try {
    return await fn();
  } finally {
    config.autoMod.mode = previous;
  }
}

async function setup() {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'author' });
  const viewer = await db.createUser({ name: 'viewer' });
  const adult = await db.createUser({ name: 'adult' });
  (await db.getUserById(viewer.id)).age_estimate = 10;
  (await db.getUserById(adult.id)).age_estimate = 40;
  const post = await db.createPost({
    userId: author.id,
    content: 'secret',
    attachments: [{ type: 'image', key: 'secret.jpg' }],
  });
  await db.updatePost(post.id, { age_rating: 18 });
  return { db, author, viewer, adult, post: await db.getPostById(post.id) };
}

test('年齢制限で非表示の投稿は可視性判定でも不可視になる', async () => {
  await withAgeFeatures(async () => {
    const { db, author, viewer, adult, post } = await setup();
    assert.equal(await canViewPost(db, post, viewer.id), false);
    assert.deepEqual(await filterViewablePosts(db, [post], viewer.id), []);
    assert.equal(await canViewPost(db, post, author.id), true);
    assert.equal(await canViewPost(db, post, adult.id), true);
    // 年齢不明は mask 扱いで、存在自体は秘匿しない。
    assert.equal(await canViewPost(db, post, null), true);
  });
});

test('年齢制限で非表示の投稿はメディア一覧・いいね・アクティビティに出ない', async (t) => {
  await withAgeFeatures(async () => {
    const { db, author, viewer, post } = await setup();
    const app = express();
    app.use(express.json());
    app.locals.dbAdapter = db;
    app.use('/users', usersRouter);
    app.use('/posts', postsRouter);
    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    t.after(() => server.close());
    const session = await new SessionManager({ dbAdapter: db }).createSession(viewer.id, {});
    const headers = { authorization: `Bearer ${session.token}` };
    const base = `http://127.0.0.1:${server.address().port}`;

    const media = await (await fetch(`${base}/users/${author.id}/media`, { headers })).json();
    assert.deepEqual(media.media_items, []);

    const like = await fetch(`${base}/posts/${post.id}/like`, { method: 'POST', headers });
    assert.equal(like.status, 404);

    const activity = await fetch(`${base}/posts/${post.id}/activity`, { headers });
    assert.equal(activity.status, 404);
  });
});

test('マスク投稿の OGP と埋め込み HTML に添付が出ない', () => {
  const post = {
    id: 1,
    mask: true,
    content: 'secret',
    attachments: [{ type: 'image', key: 'secret.jpg' }],
  };
  const author = { id: 2, name: 'author' };
  const ogp = generatePostOgpTags({ post, author, publicUrl: 'https://example.com' });
  assert.ok(!ogp.includes('secret.jpg'));
  const html = generatePostHtml({ post, author, publicUrl: 'https://example.com' });
  assert.ok(!html.includes('secret.jpg'));
});

test('投票終了通知に投票タイトルが入らない', async () => {
  const created = [];
  const db = {
    async getExpiredUnnotifiedPolls() {
      return [{ id: 1, post_id: 10, user_id: 100, title: '秘密の投票' }];
    },
    async getPollVoters() { return [100, 200]; },
    async markPollClosedNotified() {},
    async getUserById(id) { return { id, name: 'author' }; },
    async getPostById(id) { return { id, userId: 100, content: 'x' }; },
    async createNotification(data) { created.push(data); return data; },
    async getUsersBlockListsByIds() { return []; },
    async isFollowing() { return true; },
  };
  const scheduler = startPollExpirationScheduler(db, { autoStart: false });
  await scheduler.run();
  scheduler.stop();
  assert.equal(created.length, 2);
  assert.ok(created.every((n) => !n.message.includes('秘密の投票')));
});

test('キーワード補完後はシリアライズ済みの古い genres が残らない', async () => {
  clearImmutablePostCache();
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'author' });
  const post = await db.createPost({ userId: author.id, content: 'ゲームの話' });
  await db.updatePost(post.id, {
    tags: ['ゲーム'],
    genres: [],
    tagsGeneratedAt: new Date().toISOString(),
    extractionVersion: EXTRACTION_VERSION,
  });
  const before = await serializePost(db, await db.getPostById(post.id), null);
  assert.deepEqual(before.genres, []);

  const jobs = [];
  const service = new PostKeywordBackfillService({
    postActionQueue: { enqueue(name, job) { jobs.push(job); } },
  });
  assert.equal(service.enqueue(db, await db.getPostById(post.id)), true);
  while (jobs.length > 0) await jobs.shift()();

  const after = await serializePost(db, await db.getPostById(post.id), null);
  assert.ok(after.genres.length > 0);
  clearImmutablePostCache();
});
