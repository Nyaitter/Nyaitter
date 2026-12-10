'use strict';

// ブロック一覧の総量に上限があることの回帰テスト。一覧はユーザー行に
// まとめて保存され可視性判定のたびに読まれるため、存在しないIDも含めて
// 際限なく積めると保存量と判定コストが膨らむ。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const usersRouter = require('./users');

const MAX_BLOCKED_USERS = 10000;

async function setup(block = []) {
  const db = new InMemoryAdapter();
  const user = await db.createUser({ name: 'blocker' });
  if (block.length) await db.updateUserProfile(user.id, { block });
  const target = await db.createUser({ name: 'target' });
  const session = await new SessionManager({ dbAdapter: db }).createSession(user.id, {});
  const app = express();
  app.use(express.json({ limit: '4mb' }));
  app.locals.dbAdapter = db;
  app.use('/users', usersRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const call = async (method, path, body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method,
      headers: { authorization: `Bearer ${session.token}`, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };
  return { db, user, target, server, call };
}

test('プロフィール更新で上限を超えるブロック一覧は保存できない', async (t) => {
  const { db, user, server, call } = await setup();
  t.after(() => server.close());
  const ids = Array.from({ length: MAX_BLOCKED_USERS + 1 }, (_, i) => 100000 + i);
  const result = await call('PUT', '/users/me', { block: ids });
  assert.equal(result.status, 400, JSON.stringify(result.body).slice(0, 200));
  assert.equal((await db.getUserById(user.id)).block.length, 0);
});

test('上限ちょうどのブロック一覧は保存でき、解除は上限到達後もできる', async (t) => {
  const { db, user, target, server, call } = await setup();
  t.after(() => server.close());
  const ids = Array.from({ length: MAX_BLOCKED_USERS }, (_, i) => 100000 + i);
  const saved = await call('PUT', '/users/me', { block: ids });
  assert.equal(saved.status, 200, JSON.stringify(saved.body).slice(0, 200));
  assert.equal((await db.getUserById(user.id)).block.length, MAX_BLOCKED_USERS);

  // 上限到達後の新規ブロックは切り替え経路でも増やせない。
  const added = await call('POST', `/users/${target.id}/block`);
  assert.equal(added.status, 400, JSON.stringify(added.body).slice(0, 200));
  assert.equal((await db.getUserById(user.id)).block.length, MAX_BLOCKED_USERS);

  // 既存の解除はできる。
  const removed = await call('POST', '/users/100000/block');
  assert.equal(removed.status, 200, JSON.stringify(removed.body).slice(0, 200));
  assert.equal(removed.body.blocked, false);
  assert.equal((await db.getUserById(user.id)).block.length, MAX_BLOCKED_USERS - 1);
});

test('上限を超えた保存済み一覧でも、増やさない更新はできる', async (t) => {
  const over = Array.from({ length: MAX_BLOCKED_USERS + 5 }, (_, i) => 100000 + i);
  const { db, user, server, call } = await setup(over);
  t.after(() => server.close());
  const shrunk = await call('PUT', '/users/me', { block: over.slice(0, MAX_BLOCKED_USERS + 1) });
  assert.equal(shrunk.status, 200, JSON.stringify(shrunk.body).slice(0, 200));
  assert.equal((await db.getUserById(user.id)).block.length, MAX_BLOCKED_USERS + 1);
  const grown = await call('PUT', '/users/me', { block: [...over, 999999] });
  assert.equal(grown.status, 400, JSON.stringify(grown.body).slice(0, 200));
});
