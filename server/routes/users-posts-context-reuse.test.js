'use strict';

// プロフィールの投稿一覧（/users/:userId/posts）で、走査時に作った可視性
// コンテキストを最終ページ分へ作り直さず使い回すことの回帰テスト。
// 使い回しても表示結果が変わらないことと、著者・関係の再取得が
// 走査分だけで済むことを確認する。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const usersRouter = require('./users');

const BASE_TIME = Date.UTC(2026, 0, 1, 0, 0, 0);

async function startApp(db) {
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('/users', usersRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return server;
}

async function get(server, path, token) {
  const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  return body;
}

function countCalls(db, method) {
  const state = { calls: 0 };
  const orig = db[method].bind(db);
  db[method] = async (...args) => {
    state.calls += 1;
    return orig(...args);
  };
  return state;
}

test('投稿一覧は走査分の取得だけで返り、非公開・予約・返信の出し分けも変わらない', async (t) => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'reuse-author' });
  const viewer = await db.createUser({ name: 'reuse-viewer' });
  await db.toggleFollow(viewer.id, author.id);
  await db.toggleFollow(author.id, viewer.id);
  const root = await db.createPost({ userId: viewer.id, content: 'root', createdAt: new Date(BASE_TIME) });
  for (let i = 0; i < 30; i += 1) {
    await db.createPost({ userId: author.id, content: `post ${i}`, createdAt: new Date(BASE_TIME + (i + 1) * 1000) });
  }
  await db.createPost({ userId: author.id, content: 'reply to viewer', replyTo: root.id, createdAt: new Date(BASE_TIME + 40000) });
  await db.createPost({ userId: author.id, content: 'locked post', lock: true, createdAt: new Date(BASE_TIME + 41000) });
  await db.createPost({ userId: author.id, content: 'scheduled post', scheduledAt: new Date(BASE_TIME + 10 ** 10), createdAt: new Date(BASE_TIME + 42000) });

  const session = await new SessionManager({ dbAdapter: db }).createSession(viewer.id, {});
  const authors = countCalls(db, 'getPostAuthorsByIds');
  const snapshots = countCalls(db, 'getFollowRelationshipSnapshot');
  const server = await startApp(db);
  t.after(() => server.close());

  const page = await get(server, `/users/${author.id}/posts?limit=100`, session.token);
  const contents = page.posts.map((post) => post.content);
  assert.equal(contents.length, 32);
  assert.ok(contents.includes('reply to viewer'));
  assert.ok(contents.includes('locked post'));
  assert.ok(!contents.includes('scheduled post'));
  assert.equal(page.has_more, false);
  // 1チャンクで済む走査では、著者の取得は走査時の1回と、走査に
  // 含まれない親投稿の著者分1回だけになる。関係の取得は1回だけ。
  assert.equal(authors.calls, 2);
  assert.equal(snapshots.calls, 1);

  const replies = await get(server, `/users/${author.id}/posts?limit=10&mode=replies`, session.token);
  assert.deepEqual(replies.posts.map((post) => post.content), ['reply to viewer']);
});

test('投稿一覧はゲストでも従来どおり返る', async (t) => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'reuse-guest-author' });
  for (let i = 0; i < 5; i += 1) {
    await db.createPost({ userId: author.id, content: `guest post ${i}`, createdAt: new Date(BASE_TIME + i * 1000) });
  }
  await db.createPost({ userId: author.id, content: 'guest locked', lock: true, createdAt: new Date(BASE_TIME + 9000) });
  const server = await startApp(db);
  t.after(() => server.close());
  const page = await get(server, `/users/${author.id}/posts?limit=100`);
  assert.equal(page.posts.length, 5);
  assert.ok(!page.posts.some((post) => post.content === 'guest locked'));
});
