'use strict';

// プロフィール更新の設定マージで、未知キーを積み重ねて保存量を際限なく
// 増やせないことの回帰テスト。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const config = require('../config');
const usersRouter = require('./users');

async function setup(settings) {
  const db = new InMemoryAdapter();
  const user = await db.createUser({ name: 'setter', settings });
  const session = await new SessionManager({ dbAdapter: db }).createSession(user.id, {});
  const app = express();
  app.use(express.json({ limit: '4mb' }));
  app.locals.dbAdapter = db;
  app.use('/users', usersRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const put = async (body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/users/me`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${session.token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };
  return { db, user, server, put };
}

test('設定マージを繰り返しても保存量の上限を超えて増やせない', async (t) => {
  const { db, user, server, put } = await setup({});
  t.after(() => server.close());
  const limit = config.limits.userSettingsBytes;
  assert.ok(Number.isInteger(limit) && limit > 0);
  const chunk = 'x'.repeat(Math.floor(limit * 0.6));

  const first = await put({ settings: { bulk_a: chunk } });
  assert.equal(first.status, 200, JSON.stringify(first.body).slice(0, 200));

  const second = await put({ settings: { bulk_b: chunk } });
  assert.equal(second.status, 400, JSON.stringify(second.body).slice(0, 200));

  const stored = await db.getUserById(user.id);
  assert.equal(stored.settings.bulk_b, undefined);
  assert.ok(Buffer.byteLength(JSON.stringify(stored.settings)) <= limit);
});

test('上限を超えた保存済み設定でも、増やさない更新は従来どおりできる', async (t) => {
  const limit = config.limits.userSettingsBytes;
  const { db, user, server, put } = await setup({ bulk: 'x'.repeat(limit + 1024), show_ranks: true });
  t.after(() => server.close());

  const replaced = await put({ settings: { bulk: 'y'.repeat(limit + 1024) } });
  assert.equal(replaced.status, 200, JSON.stringify(replaced.body).slice(0, 200));

  const shrunk = await put({ settings: { bulk: 'small' } });
  assert.equal(shrunk.status, 200, JSON.stringify(shrunk.body).slice(0, 200));
  const stored = await db.getUserById(user.id);
  assert.equal(stored.settings.bulk, 'small');
});

test('画像・設定・ブロックの同時更新では保存済みプロフィールを再利用する', async (t) => {
  const { db, user, server, put } = await setup({ show_follow: true });
  t.after(() => server.close());
  const legacyBlock = Array.from({ length: 10001 }, (_, i) => user.id + i + 1);
  await db.updateUserProfile(user.id, { block: legacyBlock });
  const readUser = t.mock.method(db, 'getUserById');

  const result = await put({
    header_image: null,
    settings: { show_follower: false },
    block: legacyBlock,
  });
  assert.equal(result.status, 200, JSON.stringify(result.body).slice(0, 200));
  assert.equal(result.body.user.header_image, null);
  assert.equal(result.body.user.settings.show_follow, true);
  assert.equal(result.body.user.settings.show_follower, false);
  assert.deepEqual(result.body.user.block, legacyBlock);
  assert.equal(readUser.mock.callCount(), 3);
});

test('ブロックを解除・追加した相手だけを順にキャッシュから外す', async (t) => {
  const { db, user, server, put } = await setup({});
  t.after(() => server.close());
  const [a, b, c, d] = [1, 2, 3, 4].map(n => user.id + n);
  await db.updateUserProfile(user.id, { block: [b, c] });
  const invalidate = t.mock.method(require('../utils/TimelineCacheManager'), 'invalidateRelationshipEntries');
  const result = await put({ block: [d, a, c, a, user.id] });
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.user.block, [a, c, d]);
  assert.deepEqual(invalidate.mock.calls.map(call => call.arguments), [[user.id, b], [user.id, a], [user.id, d]]);
});
