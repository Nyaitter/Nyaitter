'use strict';

// キューに入った反応・フォローが、実行時に表示できなくなっていたら
// 行われないことの回帰テスト。受付時の判定を使い回さない。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const postsRouter = require('./posts');
const usersRouter = require('./users');

function makeQueue() {
  const fns = [];
  return {
    fns,
    enqueue(_type, run) {
      fns.push(run);
      return 'action-test';
    },
  };
}

async function setup() {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'author' });
  const liker = await db.createUser({ name: 'liker' });
  const post = await db.createPost({ userId: author.id, content: 'hello' });
  const queue = makeQueue();
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.locals.postActionQueue = queue;
  app.use('/posts', postsRouter);
  app.use('/users', usersRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const tokenFor = async (userId) => (await new SessionManager({ dbAdapter: db }).createSession(userId, {})).token;
  return { db, server, queue, author, liker, post, tokenFor };
}

async function postJson(ctx, path, token, body = {}) {
  const res = await fetch(`http://127.0.0.1:${ctx.server.address().port}${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return res;
}

test('実行時に表示できなくなった投稿へのいいねは付かない', async (t) => {
  const ctx = await setup();
  t.after(() => ctx.server.close());
  const res = await postJson(ctx, `/posts/${ctx.post.id}/like`, await ctx.tokenFor(ctx.liker.id));
  assert.equal(res.status, 202, await res.text());
  assert.equal(ctx.queue.fns.length, 1, 'いいねがキューに入る');

  // 実行前に投稿者が反応者を遮断する。
  await ctx.db.toggleBlock(ctx.author.id, ctx.liker.id);
  await ctx.queue.fns[0]();

  assert.equal(await ctx.db.hasUserLikedPost(ctx.liker.id, ctx.post.id), false, 'いいねは付かない');
  const notifications = await ctx.db.getNotifications(ctx.author.id, 50, 0);
  assert.equal(notifications.filter((n) => n.type === 'like').length, 0, 'いいね通知も作られない');
});

test('実行時に表示できる投稿へのいいねは従来どおり付く', async (t) => {
  const ctx = await setup();
  t.after(() => ctx.server.close());
  const res = await postJson(ctx, `/posts/${ctx.post.id}/like`, await ctx.tokenFor(ctx.liker.id));
  assert.equal(res.status, 202, await res.text());
  await ctx.queue.fns[0]();
  assert.equal(await ctx.db.hasUserLikedPost(ctx.liker.id, ctx.post.id), true, 'いいねが付く');
});

test('実行前にブロック関係ができたフォローは作られない', async (t) => {
  const ctx = await setup();
  t.after(() => ctx.server.close());
  const res = await postJson(ctx, `/users/${ctx.author.id}/follow`, await ctx.tokenFor(ctx.liker.id));
  assert.equal(res.status, 202, await res.text());
  assert.equal(ctx.queue.fns.length, 1, 'フォローがキューに入る');

  // 実行前に相手がフォロー者を遮断する。
  await ctx.db.toggleBlock(ctx.author.id, ctx.liker.id);
  await ctx.queue.fns[0]();

  assert.equal(await ctx.db.isFollowing(ctx.liker.id, ctx.author.id), false, 'フォローは作られない');
  const notifications = await ctx.db.getNotifications(ctx.author.id, 50, 0);
  assert.equal(notifications.filter((n) => n.type === 'follow').length, 0, 'フォロー通知も作られない');
});

test('実行前にブロック関係がないフォローは従来どおり作られる', async (t) => {
  const ctx = await setup();
  t.after(() => ctx.server.close());
  const res = await postJson(ctx, `/users/${ctx.author.id}/follow`, await ctx.tokenFor(ctx.liker.id));
  assert.equal(res.status, 202, await res.text());
  await ctx.queue.fns[0]();
  assert.equal(await ctx.db.isFollowing(ctx.liker.id, ctx.author.id), true, 'フォローが作られる');
});
