'use strict';

// プロフィールの投稿一覧（/users/:userId/posts）で、表示条件で落ちる投稿が
// 大量に続いても1リクエストの走査量が上限で止まり、has_more で続きを
// 示せることの回帰テスト。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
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

async function get(server, path) {
  const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`);
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  return body;
}

function countFetches(db) {
  const state = { calls: 0, rows: 0 };
  const orig = db.getPostsByUserId.bind(db);
  db.getPostsByUserId = async (...args) => {
    state.calls += 1;
    const rows = await orig(...args);
    state.rows += rows.length;
    return rows;
  };
  return state;
}

test('posts は返信だけの大量投稿の後ろにある通常投稿にも届く', async (t) => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'prolific' });
  const parent = await db.createPost({ userId: author.id, content: 'parent', createdAt: new Date(BASE_TIME) });
  const TOTAL = 5200;
  for (let i = 0; i < TOTAL; i += 1) {
    await db.createPost({
      userId: author.id,
      content: `r${i}`,
      replyTo: parent.id,
      createdAt: new Date(BASE_TIME + (i + 1) * 1000),
    });
  }
  const fetches = countFetches(db);
  const server = await startApp(db);
  t.after(() => server.close());
  const page = await get(server, `/users/${author.id}/posts?mode=posts&limit=30&offset=0`);
  // 候補IDを直接辿るため、返信の山の後ろにある通常投稿（parent）にも届く。
  // 走査上限で打ち切る旧挙動では parent は返らなかった。
  assert.deepEqual(page.posts.map((p) => p.id), [parent.id]);
  assert.equal(page.has_more, false);
  assert.ok(fetches.rows <= 5000, `走査行数が上限以下であること (actual: ${fetches.rows})`);
});

test('posts は巨大な offset でも走査が上限で止まる', async (t) => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'prolific2' });
  const TOTAL = 5200;
  for (let i = 0; i < TOTAL; i += 1) {
    await db.createPost({
      userId: author.id,
      content: `p${i}`,
      createdAt: new Date(BASE_TIME + i * 1000),
    });
  }
  const fetches = countFetches(db);
  const server = await startApp(db);
  t.after(() => server.close());
  const page = await get(server, `/users/${author.id}/posts?mode=all&limit=30&offset=100000`);
  assert.deepEqual(page.posts, []);
  assert.ok(fetches.rows <= 5000, `走査行数が上限以下であること (actual: ${fetches.rows})`);
});

test('posts は上限未満では従来どおり全ページに到達できる', async (t) => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'mixed' });
  const parent = await db.createPost({ userId: author.id, content: 'parent', createdAt: new Date(BASE_TIME) });
  const plain = [];
  let seq = 0;
  for (let i = 0; i < 5; i += 1) {
    seq += 1;
    plain.push(await db.createPost({ userId: author.id, content: `p${seq}`, createdAt: new Date(BASE_TIME + seq * 1000) }));
    seq += 1;
    await db.createPost({ userId: author.id, content: `r${seq}`, replyTo: parent.id, createdAt: new Date(BASE_TIME + seq * 1000) });
  }
  const server = await startApp(db);
  t.after(() => server.close());
  // parent 自身も通常投稿として含まれる。
  const expected = [parent, ...plain].reverse().map((p) => p.id);
  const seen = [];
  const hasMoreSeq = [];
  for (let offset = 0; offset < 7; offset += 2) {
    const page = await get(server, `/users/${author.id}/posts?mode=posts&limit=2&offset=${offset}`);
    seen.push(...page.posts.map((p) => p.id));
    hasMoreSeq.push(page.has_more);
  }
  assert.deepEqual(seen, expected);
  assert.deepEqual(hasMoreSeq, [true, true, false, false]);
});
