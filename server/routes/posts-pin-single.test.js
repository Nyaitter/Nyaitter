'use strict';

// 固定投稿は1件だけ表示されるため、ピン留めも1件に保たれることの回帰テスト。
// 複数を積めると表示されないピンが残り、表示中のピンを外したときに
// 古いピンが意図せず復活する。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const postsRouter = require('./posts');

async function setup() {
  const db = new InMemoryAdapter();
  const user = await db.createUser({ name: 'pinner' });
  const session = await new SessionManager({ dbAdapter: db }).createSession(user.id, {});
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('/posts', postsRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const pin = async (postId) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/posts/${postId}/pin`, {
      method: 'POST',
      headers: { authorization: `Bearer ${session.token}` },
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };
  return { db, user, server, pin };
}

test('別の投稿をピン留めすると前のピンは外れる', async (t) => {
  const { db, user, server, pin } = await setup();
  t.after(() => server.close());
  const first = await db.createPost({ userId: user.id, content: 'first' });
  const second = await db.createPost({ userId: user.id, content: 'second' });

  assert.equal((await pin(first.id)).body.pinned, true);
  const moved = await pin(second.id);
  assert.equal(moved.body.pinned, true);
  assert.equal(moved.body.pin_id, second.id);
  assert.deepEqual((await db.getPinnedPosts(user.id)).map((post) => post.id), [second.id]);
  assert.equal(await db.getPinnedPostId(user.id), second.id);

  // 表示中のピンを外しても古いピンは復活しない。
  const removed = await pin(second.id);
  assert.equal(removed.body.pinned, false);
  assert.equal(await db.getPinnedPostId(user.id), null);
  assert.deepEqual(await db.getPinnedPosts(user.id), []);
});

test('積み上がった旧ピンも次のピン操作で1件に整理される', async (t) => {
  const { db, user, server, pin } = await setup();
  t.after(() => server.close());
  const posts = [];
  for (const content of ['a', 'b', 'c']) {
    posts.push(await db.createPost({ userId: user.id, content }));
  }
  // 旧経路で複数積まれた状態を直接作る。
  for (const post of posts) await db.togglePin(user.id, post.id);
  assert.equal((await db.getPinnedPosts(user.id)).length, 3);

  const target = await db.createPost({ userId: user.id, content: 'target' });
  assert.equal((await pin(target.id)).body.pinned, true);
  assert.deepEqual((await db.getPinnedPosts(user.id)).map((post) => post.id), [target.id]);
});

test('他人の投稿は従来どおりピン留めできない', async (t) => {
  const { db, server, pin } = await setup();
  t.after(() => server.close());
  const other = await db.createUser({ name: 'other' });
  const post = await db.createPost({ userId: other.id, content: 'not mine' });
  const result = await pin(post.id);
  assert.equal(result.status, 400);
});
