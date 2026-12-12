'use strict';

// グループ検索が検索除外・NGワードをすり抜けることへの回帰テスト。
// グループ投稿も全体検索と同じ発見可能性の判定を通す。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const postsRouter = require('./posts');

const GROUP_ID = '123e4567-e89b-42d3-a456-426614174004';
const Q = 'apple';

async function setup() {
  const db = new InMemoryAdapter();
  const viewer = await db.createUser({ name: 'viewer' });
  const author = await db.createUser({ name: 'author' });
  const shadowAuthor = await db.createUser({ name: 'shadowAuthor' });
  await db.setUserStatus(shadowAuthor.id, { shadow: true });
  const group = await db.createGroup({ id: GROUP_ID, ownerId: author.id, name: 'g', visibility: 'open' });
  for (const user of [viewer, author, shadowAuthor]) {
    await db.createGroupMembership({ groupId: group.id, userId: user.id, status: 'active' });
  }
  await db.updateUserProfile(viewer.id, { settings: { ng_words: ['forbiddenword'] } });
  const normalPost = await db.createPost({ userId: author.id, content: `${Q} normal`, groupId: group.id });
  const shadowPost = await db.createPost({ userId: shadowAuthor.id, content: `${Q} shadow`, groupId: group.id });
  const ngPost = await db.createPost({ userId: author.id, content: `${Q} forbiddenword`, groupId: group.id });
  const session = await new SessionManager({ dbAdapter: db }).createSession(viewer.id, {});
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('/posts', postsRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return { db, server, token: session.token, normalPost, shadowPost, ngPost };
}

test('グループ検索では検索除外の著者とNGワードの投稿が出ない', async (t) => {
  const ctx = await setup();
  t.after(() => ctx.server.close());
  const res = await fetch(`http://127.0.0.1:${ctx.server.address().port}/posts/search?q=${Q}&limit=20`, {
    headers: { authorization: `Bearer ${ctx.token}` },
  });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  const ids = (body.posts || []).map((post) => Number(post.id));
  assert.ok(ids.includes(Number(ctx.normalPost.id)), '通常のグループ投稿は出る');
  assert.ok(!ids.includes(Number(ctx.shadowPost.id)), '検索除外の著者のグループ投稿は出ない');
  assert.ok(!ids.includes(Number(ctx.ngPost.id)), 'NGワードを含むグループ投稿は出ない');
});
