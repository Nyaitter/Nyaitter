'use strict';

// 凍結したアカウントの WebSocket 接続が残り続けないことの回帰テスト。
// HTTP は requireAuth が凍結を毎回確認するが、接続済みの WebSocket と
// 新規の WebSocket 接続は凍結では止まらなかった。セッション自体は
// 異議申し立てに必要なため、凍結では無効化しない。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const { ModerationReportService } = require('../services/ModerationReportService');
const usersRouter = require('./users');

function fakeRealtime() {
  const closed = [];
  return { closed, closeUser(userId, code, reason) { closed.push({ userId: Number(userId), code, reason }); } };
}

async function setupRoute(t) {
  const db = new InMemoryAdapter();
  const admin = await db.createUser({ name: 'admin', admin: true });
  const target = await db.createUser({ name: 'target' });
  const sessionManager = new SessionManager({ dbAdapter: db });
  const adminSession = await sessionManager.createSession(admin.id, {});
  const targetSession = await sessionManager.createSession(target.id, {});
  const realtime = fakeRealtime();
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.locals.realtime = realtime;
  app.use('/users', usersRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => server.close());
  return { db, admin, target, sessionManager, adminSession, targetSession, realtime, base: `http://127.0.0.1:${server.address().port}` };
}

async function putAdmin(ctx, body) {
  const res = await fetch(`${ctx.base}/users/${ctx.target.id}`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${ctx.adminSession.token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

test('管理画面からの凍結で対象の接続が閉じられ、セッションは申し立て用に残る', async (t) => {
  const ctx = await setupRoute(t);
  const { status } = await putAdmin(ctx, { freeze: 'spam' });
  assert.equal(status, 200);
  assert.equal((await ctx.db.getUserById(ctx.target.id)).freeze, 'spam');
  assert.deepEqual(ctx.realtime.closed.map((entry) => entry.userId), [ctx.target.id]);
  const session = await ctx.sessionManager.validateToken(ctx.targetSession.token);
  assert.equal(Number(session.userId), ctx.target.id);
});

test('凍結解除と認証だけの変更では接続は閉じられない', async (t) => {
  const ctx = await setupRoute(t);
  await putAdmin(ctx, { freeze: 'spam' });
  ctx.realtime.closed.length = 0;
  const unfreeze = await putAdmin(ctx, { freeze: null });
  assert.equal(unfreeze.status, 200);
  assert.equal(ctx.realtime.closed.length, 0);
  const verify = await putAdmin(ctx, { verify: true });
  assert.equal(verify.status, 200);
  assert.equal(ctx.realtime.closed.length, 0);
});

test('報告対応での凍結でも対象の接続が閉じられる', async () => {
  const db = new InMemoryAdapter();
  const realtime = fakeRealtime();
  const service = new ModerationReportService({ dbAdapter: db, realtime });
  const siteAdmin = await db.createUser({ name: 'site-admin', admin: true });
  const author = await db.createUser({ name: 'author' });
  const reporter = await db.createUser({ name: 'reporter' });
  const post = await db.createPost({ userId: author.id, content: 'plain post' });
  const report = await service.createReport({
    reporterUserId: reporter.id,
    targetKind: 'post',
    targetId: post.id,
    description: '問題のあるポストです',
  });
  await service.resolveReport({
    reportId: report.id,
    adminId: siteAdmin.id,
    actions: { freeze: true, freezeReason: '荒らし', targetUserId: author.id },
  });
  assert.equal((await db.getUserById(author.id)).freeze, '荒らし');
  assert.deepEqual(realtime.closed.map((entry) => entry.userId), [author.id]);
});

test('凍結以外の報告対応では接続は閉じられない', async () => {
  const db = new InMemoryAdapter();
  const realtime = fakeRealtime();
  const service = new ModerationReportService({ dbAdapter: db, realtime });
  const siteAdmin = await db.createUser({ name: 'site-admin', admin: true });
  const author = await db.createUser({ name: 'author' });
  const reporter = await db.createUser({ name: 'reporter' });
  const post = await db.createPost({ userId: author.id, content: 'plain post' });
  const report = await service.createReport({
    reporterUserId: reporter.id,
    targetKind: 'post',
    targetId: post.id,
    description: '問題のあるポストです',
  });
  await service.resolveReport({
    reportId: report.id,
    adminId: siteAdmin.id,
    actions: { maskPost: true, maskReason: '暴力的' },
  });
  assert.equal(realtime.closed.length, 0);
});
