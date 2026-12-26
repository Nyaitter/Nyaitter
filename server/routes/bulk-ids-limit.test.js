'use strict';

// 一括取得は1回あたりの件数に上限を持ち、上限を超えた要求は処理しない。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const postsRouter = require('./posts');
const usersRouter = require('./users');

async function setup() {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ scid: 'bulk_author', name: 'Author', auth_provider: 'scratch' });
  const post = await db.createPost({ userId: author.id, content: 'bulk target' });
  const app = express();
  app.use(express.json({ limit: '4mb' }));
  app.locals.dbAdapter = db;
  app.use('/posts', postsRouter);
  app.use('/users', usersRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const call = async (method, path, body = undefined) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method,
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };
  return { db, author, post, server, call };
}

test('hydrate と metrics は上限を超える post_ids を拒否し、上限内は従来どおり返す', async (t) => {
  const { post, server, call } = await setup();
  t.after(() => server.close());

  const tooMany = Array.from({ length: 1001 }, (_, i) => i + 1);
  assert.equal((await call('POST', '/posts/hydrate', { post_ids: tooMany })).status, 400);
  assert.equal((await call('POST', '/posts/metrics', { post_ids: tooMany })).status, 400);

  const hydrated = await call('POST', '/posts/hydrate', { post_ids: [post.id] });
  assert.equal(hydrated.status, 200, JSON.stringify(hydrated.body).slice(0, 200));
  assert.equal(hydrated.body.posts.length, 1);
  const metrics = await call('POST', '/posts/metrics', { post_ids: [post.id] });
  assert.equal(metrics.status, 200, JSON.stringify(metrics.body).slice(0, 200));
  assert.equal(metrics.body.metrics.length, 1);

  // 配列でない指定でも 500 にならない。
  assert.equal((await call('POST', '/posts/hydrate', { post_ids: '1' })).status, 200);
  assert.equal((await call('POST', '/posts/metrics', { post_ids: '1' })).status, 200);
});

test('presence とユーザー一括取得は上限を超える ID 指定を拒否する', async (t) => {
  const { author, server, call } = await setup();
  t.after(() => server.close());

  const tooMany = Array.from({ length: 1001 }, (_, i) => i + 1);
  assert.equal((await call('POST', '/users/presence', { user_ids: tooMany })).status, 400);
  const presence = await call('POST', '/users/presence', { user_ids: [author.id] });
  assert.equal(presence.status, 200, JSON.stringify(presence.body).slice(0, 200));
  assert.ok(presence.body.presence[author.id]);

  const batch = await call('GET', `/users/?ids=${tooMany.join(',')}`);
  assert.equal(batch.status, 400);
  const ok = await call('GET', `/users/?ids=${author.id}`);
  assert.equal(ok.status, 200, JSON.stringify(ok.body).slice(0, 200));
  assert.equal(ok.body.users.length, 1);
});
