'use strict';

// トレンド投稿キャッシュが生オブジェクトを保持し、削除・編集・鍵化が
// 最長5分反映されないことへの回帰テスト。順位だけを保持し、返却時に
// 現行行で取り直す。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const { invalidateImmutablePostCache } = require('../utils/serialize');
const postsRouter = require('./posts');

async function setup() {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'author' });
  const likers = [];
  for (let i = 0; i < 3; i += 1) {
    likers.push(await db.createUser({ name: `liker${i}` }));
  }
  const postA = await db.createPost({ userId: author.id, content: 'trending A original' });
  const postB = await db.createPost({ userId: author.id, content: 'trending B original' });
  for (const liker of likers) await db.toggleLike(liker.id, postA.id);
  for (const liker of likers.slice(0, 2)) await db.toggleLike(liker.id, postB.id);
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('/posts', postsRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return { db, server, postA, postB };
}

async function trending(ctx) {
  const res = await fetch(`http://127.0.0.1:${ctx.server.address().port}/posts/trending?limit=20`);
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  return body.posts || [];
}

test('トレンドは削除された投稿を返さず、編集後の本文を返す', async (t) => {
  const ctx = await setup();
  t.after(() => ctx.server.close());
  const rank = ctx.db.getTrendingPosts.bind(ctx.db);
  const rankCalls = [];
  ctx.db.getTrendingPosts = async (...args) => {
    rankCalls.push(args);
    return (await rank(...args)).map(({ id }) => ({ id }));
  };
  const first = await trending(ctx);
  const firstIds = first.map((post) => Number(post.id));
  assert.deepEqual(firstIds, [Number(ctx.postA.id), Number(ctx.postB.id)]);

  await ctx.db.adminDeletePost(ctx.postA.id);
  await ctx.db.updatePost(ctx.postB.id, { content: 'trending B edited', viewContent: 'trending B edited' });
  // 実際の編集経路と同じく直列化キャッシュも無効化する。
  invalidateImmutablePostCache(ctx.postB.id);

  const second = await trending(ctx);
  const secondIds = second.map((post) => Number(post.id));
  assert.ok(!secondIds.includes(Number(ctx.postA.id)), '削除された A はトレンドから消える');
  const postB = second.find((post) => Number(post.id) === Number(ctx.postB.id));
  assert.ok(postB, 'B はトレンドに残る');
  assert.match(String(postB.content || ''), /edited/, 'B は編集後の本文を返す');
  assert.deepEqual(rankCalls, [[20, { idsOnly: true }]]);
});
