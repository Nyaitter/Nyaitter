'use strict';

// 引用一覧で、表示できない引用が取得窓を占有しても空ページにならず、
// 表示可能な引用だけを基準に offset で辿れることの回帰テスト。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const postsRouter = require('./posts');

const BASE_TIME = Date.UTC(2026, 0, 1, 0, 0, 0);

async function setup({ blockedCount = 60, visibleCount = 10 } = {}) {
  const db = new InMemoryAdapter();
  const viewer = await db.createUser({ name: 'viewer' });
  const blocked = await db.createUser({ name: 'blocked' });
  const other = await db.createUser({ name: 'other' });
  const target = await db.createPost({ userId: other.id, content: 'target', createdAt: new Date(BASE_TIME) });
  await db.toggleBlock(viewer.id, blocked.id);
  let seq = 0;
  const visibleIds = [];
  for (let i = 0; i < visibleCount; i += 1) {
    seq += 1;
    const quote = await db.createPost({ userId: other.id, content: `visible ${i}`, repostTo: target.id, createdAt: new Date(BASE_TIME + seq * 1000) });
    visibleIds.push(quote.id);
  }
  for (let i = 0; i < blockedCount; i += 1) {
    seq += 1;
    await db.createPost({ userId: blocked.id, content: `blocked ${i}`, repostTo: target.id, createdAt: new Date(BASE_TIME + seq * 1000) });
  }
  const session = await new SessionManager({ dbAdapter: db }).createSession(viewer.id, {});
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('/posts', postsRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return { server, token: session.token, targetId: target.id, visibleIds };
}

async function getQuotes(ctx, params) {
  const res = await fetch(`http://127.0.0.1:${ctx.server.address().port}/posts/${ctx.targetId}/quotes?${new URLSearchParams(params)}`, {
    headers: { authorization: `Bearer ${ctx.token}` },
  });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  return body;
}

test('quotes はブロック相手の引用が新しい側を占有しても空ページにならない', async (t) => {
  const ctx = await setup({});
  t.after(() => ctx.server.close());
  const page = await getQuotes(ctx, { limit: '50', offset: '0' });
  assert.deepEqual(page.quotes.map((q) => q.id), [...ctx.visibleIds].reverse());
});

test('quotes は offset が表示可能な引用基準で全ページに到達できる', async (t) => {
  const ctx = await setup({});
  t.after(() => ctx.server.close());
  const seen = [];
  for (const offset of [0, 4, 8]) {
    const page = await getQuotes(ctx, { limit: '4', offset: String(offset) });
    seen.push(...page.quotes.map((q) => q.id));
  }
  assert.deepEqual(seen, [...ctx.visibleIds].reverse());
});
