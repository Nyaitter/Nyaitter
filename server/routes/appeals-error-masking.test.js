'use strict';

// 異議申し立て作成で内部エラーが起きたときに、内部のエラーメッセージが
// 応答へ露出することへの回帰テスト。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const appealsRouter = require('./appeals');

async function setup(createFreezeAppeal) {
  const db = new InMemoryAdapter();
  const user = await db.createUser({ name: 'frozen-user' });
  db.users.get(user.id).freeze = 'spam';
  const session = await new SessionManager({ dbAdapter: db }).createSession(user.id, {});
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.locals.moderationReportService = {
    createFreezeAppeal,
    async getFreezeAppealStatus() { return null; },
  };
  app.use('/appeals', appealsRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return { server, token: session.token };
}

async function postAppeal(ctx) {
  const port = ctx.server.address().port;
  const res = await fetch(`http://127.0.0.1:${port}/appeals/`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ctx.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ description: '確認をお願いします' }),
  });
  return { status: res.status, body: await res.json() };
}

test('内部エラーは汎用メッセージで返し、内部情報を含めない', async (t) => {
  const ctx = await setup(async () => {
    throw new Error('duplicate key value violates unique constraint "moderation_reports_open_idx"');
  });
  t.after(() => ctx.server.close());
  const { status, body } = await postAppeal(ctx);
  assert.equal(status, 500);
  assert.equal(body.error, '異議申し立てを送信できませんでした');
  assert.ok(!JSON.stringify(body).includes('unique constraint'));
});

test('入力不備のエラーは従来どおり内容を返して 400 にする', async (t) => {
  const ctx = await setup(async () => {
    throw new Error('すでに確認中の異議申し立てがあります');
  });
  t.after(() => ctx.server.close());
  const { status, body } = await postAppeal(ctx);
  assert.equal(status, 400);
  assert.equal(body.error, 'すでに確認中の異議申し立てがあります');
});
