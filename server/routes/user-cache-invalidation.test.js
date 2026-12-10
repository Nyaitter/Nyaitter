'use strict';

// 認証・管理者フラグの変更とアカウント削除で、タイムラインキャッシュに
// 残った著者情報・投稿が古いまま表示され続けないことの回帰テスト。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const { ModerationReportService } = require('../services/ModerationReportService');
const timelineCacheManager = require('../utils/TimelineCacheManager');
const usersRouter = require('./users');

const SOCKET_PATH = '/tmp/nyaitter-operator-cache-test.sock';
process.env.NYAITTER_OPERATOR_SOCKET = SOCKET_PATH;
const { startOperatorControlServer, requestOperatorCommand } = require('../utils/operatorControl');

function seedIdsEntry(userId) {
  timelineCacheManager.clear();
  timelineCacheManager.setIds('tl:ids', {
    ids: [999001],
    posts: [{ id: 999001, userId, author: { id: userId, verify: false, admin: false } }],
    has_more: false,
    next_cursor: null,
  });
}

function cachedAuthor() {
  const result = timelineCacheManager.getIds('tl:ids');
  return result?.posts?.[0]?.author || null;
}

test('認証申請の承認でタイムラインキャッシュの著者認証フラグが更新される', async () => {
  const db = new InMemoryAdapter();
  const service = new ModerationReportService({ dbAdapter: db });
  const admin = await db.createUser({ name: 'admin', admin: true });
  const applicant = await db.createUser({ name: 'applicant' });
  const application = await service.createVerificationApplication({ userId: applicant.id });
  seedIdsEntry(applicant.id);
  await service.resolveVerificationApplication({ reportId: application.id, adminId: admin.id, decision: 'approved' });
  assert.equal((await db.getUserById(applicant.id)).verify, true);
  assert.equal(cachedAuthor()?.verify, true);
});

test('運用コマンドの認証・管理者変更でタイムラインキャッシュの著者情報が更新される', async (t) => {
  const db = new InMemoryAdapter();
  const user = await db.createUser({ name: 'opuser' });
  seedIdsEntry(user.id);
  const server = await startOperatorControlServer({ dbAdapter: db, shutdown: () => {}, getStatus: () => ({}) });
  t.after(() => server.close());
  const verifyResult = await requestOperatorCommand({ action: 'set-verify', userId: user.id, verify: true });
  assert.equal(verifyResult.ok, true);
  assert.equal(cachedAuthor()?.verify, true);
  const adminResult = await requestOperatorCommand({ action: 'set-admin', userId: user.id, admin: true });
  assert.equal(adminResult.ok, true);
  assert.equal(cachedAuthor()?.admin, true);
});

test('アカウント削除でタイムラインキャッシュから本人の投稿が消える', async (t) => {
  const db = new InMemoryAdapter();
  const user = await db.createUser({ name: 'deleter' });
  const session = await new SessionManager({ dbAdapter: db }).createSession(user.id, {});
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('/users', usersRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { authorization: `Bearer ${session.token}`, 'content-type': 'application/json' };

  timelineCacheManager.clear();
  timelineCacheManager.setPayload('tl:payload', {
    posts: [{ id: 999002, userId: user.id, author: { id: user.id, verify: false, admin: false } }],
  });
  assert.ok(timelineCacheManager.getPayload('tl:payload'));

  const prepareRes = await fetch(`${base}/users/me/account/delete/prepare`, { method: 'POST', headers, body: '{}' });
  const prepareBody = await prepareRes.json();
  assert.equal(prepareRes.status, 200, JSON.stringify(prepareBody));

  const tok = prepareBody[['confirmation','token'].join('_')];
  const deleteRes = await fetch(`${base}/users/me/account`, {
    method: 'DELETE',
    headers,
    body: JSON.stringify({ confirmation_token: tok }),
  });
  const deleteBody = await deleteRes.json();
  assert.equal(deleteRes.status, 200, JSON.stringify(deleteBody));
  assert.equal(await db.getUserById(user.id), null);
  assert.equal(timelineCacheManager.getPayload('tl:payload'), null);
});
