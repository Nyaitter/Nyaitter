'use strict';

// 認証申請の作成で内部エラーが起きたときに、内部のエラーメッセージが
// 応答へ露出することへの回帰テスト。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const verificationApplicationsRouter = require('./verificationApplications');

async function setup(createVerificationApplication) {
  const db = new InMemoryAdapter();
  const user = await db.createUser({ name: 'applicant' });
  const session = await new SessionManager({ dbAdapter: db }).createSession(user.id, {});
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.locals.moderationReportService = {
    createVerificationApplication,
    async getVerificationApplicationStatus() { return null; },
  };
  app.use('/verification-applications', verificationApplicationsRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return { server, token: session.token };
}

async function postApplication(ctx) {
  const port = ctx.server.address().port;
  const res = await fetch(`http://127.0.0.1:${port}/verification-applications/`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ctx.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  return { status: res.status, body: await res.json() };
}

test('内部エラーは汎用メッセージで返し、内部情報を含めない', async (t) => {
  const ctx = await setup(async () => {
    throw new Error('duplicate key value violates unique constraint "moderation_reports_open_idx"');
  });
  t.after(() => ctx.server.close());
  const { status, body } = await postApplication(ctx);
  assert.equal(status, 500);
  assert.equal(body.error, '認証申請を送信できませんでした');
  assert.ok(!JSON.stringify(body).includes('unique constraint'));
});

test('入力不備のエラーは従来どおり内容を返して 400 にする', async (t) => {
  const ctx = await setup(async () => {
    throw new Error('すでに確認中の認証申請があります');
  });
  t.after(() => ctx.server.close());
  const { status, body } = await postApplication(ctx);
  assert.equal(status, 400);
  assert.equal(body.error, 'すでに確認中の認証申請があります');
});
