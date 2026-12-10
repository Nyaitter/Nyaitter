'use strict';

// グループ系ルートで内部エラーが起きたときに、内部のエラーメッセージが
// 応答へ露出することへの回帰テスト。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const groupsRouter = require('./groups');

const GROUP_ID = '123e4567-e89b-42d3-a456-426614174002';

async function setup(patchDb) {
  const db = new InMemoryAdapter();
  const owner = await db.createUser({ name: 'owner' });
  await db.createGroup({ id: GROUP_ID, ownerId: owner.id, name: 'g', visibility: 'open' });
  if (patchDb) patchDb(db);
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('/groups', groupsRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return { server };
}

async function getGroup(ctx) {
  const port = ctx.server.address().port;
  const res = await fetch(`http://127.0.0.1:${port}/groups/${GROUP_ID}`);
  return { status: res.status, body: await res.json() };
}

test('内部エラーは汎用メッセージで返し、内部情報を含めない', async (t) => {
  const ctx = await setup((db) => {
    db.getUserById = async () => {
      throw new Error('connection terminated unexpectedly (host=db.internal:5432, db=nyaitter)');
    };
  });
  t.after(() => ctx.server.close());
  const { status, body } = await getGroup(ctx);
  assert.equal(status, 500);
  assert.equal(body.error, '内部エラーが発生しました。');
  assert.ok(!JSON.stringify(body).includes('db.internal'));
});

test('ステータス付きのエラーは従来どおり内容を返す', async (t) => {
  const ctx = await setup((db) => {
    db.getUserById = async () => {
      const error = new Error('グループ操作の権限がありません。');
      error.statusCode = 403;
      throw error;
    };
  });
  t.after(() => ctx.server.close());
  const { status, body } = await getGroup(ctx);
  assert.equal(status, 403);
  assert.equal(body.error, 'グループ操作の権限がありません。');
});
