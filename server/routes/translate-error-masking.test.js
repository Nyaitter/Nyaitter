'use strict';

// 翻訳で AI プロバイダ側のエラーが起きたときに、そのステータスや文言が
// クライアントへそのまま返ることへの回帰テスト。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const translateRouter = require('./translate');

async function setup(translate) {
  const db = new InMemoryAdapter();
  const user = await db.createUser({ name: 'reader' });
  const session = await new SessionManager({ dbAdapter: db }).createSession(user.id, {});
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.locals.translationService = { translate };
  app.use('/translate', translateRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return { server, token: session.token };
}

async function postTranslate(ctx) {
  const port = ctx.server.address().port;
  const res = await fetch(`http://127.0.0.1:${port}/translate/`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ctx.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'こんにちは', target_language: 'en' }),
  });
  return { status: res.status, body: await res.json() };
}

test('プロバイダ側の 401 はクライアントへそのまま返さない', async (t) => {
  const ctx = await setup(async () => {
    const error = new Error('AI API request failed (401)');
    error.statusCode = 401;
    throw error;
  });
  t.after(() => ctx.server.close());
  const { status, body } = await postTranslate(ctx);
  assert.equal(status, 503);
  assert.equal(body.error, '翻訳に失敗しました');
  assert.ok(!JSON.stringify(body).includes('AI API'));
});

test('混雑の 503 は従来どおり内容を返して 503 にする', async (t) => {
  const ctx = await setup(async () => {
    const error = new Error('今は混み合っています。少し待ってからお試しください');
    error.statusCode = 503;
    throw error;
  });
  t.after(() => ctx.server.close());
  const { status, body } = await postTranslate(ctx);
  assert.equal(status, 503);
  assert.equal(body.error, '今は混み合っています。少し待ってからお試しください');
});

test('入力不備のエラーは従来どおり内容を返して 400 にする', async (t) => {
  const ctx = await setup(async () => {
    throw new Error('翻訳するテキストがありません');
  });
  t.after(() => ctx.server.close());
  const { status, body } = await postTranslate(ctx);
  assert.equal(status, 400);
  assert.equal(body.error, '翻訳するテキストがありません');
});
