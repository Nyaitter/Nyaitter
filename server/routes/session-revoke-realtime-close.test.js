'use strict';

// セッションを切断しても、そのセッションで確立した WebSocket 接続が
// 残り続けないことの回帰テスト。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const ConnectionManager = require('../services/realtime/ConnectionManager');
const authRouter = require('./auth');
const { AccountRecoveryService } = require('../services/auth/AccountRecoveryService');

function fakeSocket() {
  return {
    readyState: 1,
    closedWith: null,
    close(code, reason) { this.closedWith = { code, reason }; this.readyState = 3; },
    on() {},
  };
}

test('closeUserSession は対象セッションの接続だけを閉じる', () => {
  const manager = new ConnectionManager();
  const target = fakeSocket();
  const other = fakeSocket();
  manager.register(7, target, 'hash-a');
  manager.register(7, other, 'hash-b');
  const closed = manager.closeUserSession(7, 'hash-a', 1012, 'Session revoked');
  assert.equal(closed, 1);
  assert.equal(target.closedWith?.code, 1012);
  assert.equal(other.closedWith, null);
  assert.equal(manager.hasActiveSession(7, 'hash-a'), false);
  assert.equal(manager.hasActiveSession(7, 'hash-b'), true);
  assert.equal(manager.closeUserSession(7, 'hash-unknown'), 0);
  assert.equal(manager.closeUserSession(7, null), 0);
});

async function setupRoute(t) {
  const db = new InMemoryAdapter();
  const user = await db.createUser({ name: 'owner' });
  const sessionManager = new SessionManager({ dbAdapter: db });
  const first = await sessionManager.createSession(user.id, {});
  const second = await sessionManager.createSession(user.id, {});
  const calls = [];
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.locals.realtime = {
    closeUserSession(userId, tokenHash, code, reason) { calls.push({ userId: Number(userId), tokenHash, code, reason }); },
    closeUser() {},
  };
  app.use('/auth', authRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => server.close());
  return { db, user, sessionManager, first, second, calls, base: `http://127.0.0.1:${server.address().port}` };
}

test('セッション切断でそのセッションの接続だけが閉じられる', async (t) => {
  const ctx = await setupRoute(t);
  const res = await fetch(`${ctx.base}/auth/sessions/${ctx.first.id}`, {
    method: 'DELETE',
    headers: { authorization: `Bearer ${ctx.second.token}` },
  });
  assert.equal(res.status, 200);
  assert.equal(ctx.calls.length, 1);
  assert.equal(ctx.calls[0].userId, ctx.user.id);
  assert.equal(ctx.calls[0].tokenHash, SessionManager.hashToken(ctx.first.token));
  assert.equal(await ctx.sessionManager.validateToken(ctx.first.token), null);
  assert.ok(await ctx.sessionManager.validateToken(ctx.second.token));
});

test('アカウント復旧のブロックで対象IPのセッション接続だけが閉じられる', async () => {
  const closed = [];
  const invalidated = [];
  const db = {
    async decideAccountRecoveryRequest(userId, requestId, decision) {
      return { id: requestId, userId, status: 'blocked', ipHash: 'bad-ip', ipMasked: '203.0.113.*', authProvider: 'github' };
    },
    async getUserAuthProviders() { return []; },
    async blockLoginIp() {},
    async revokeTrustedLoginIp() {},
    async getUserSessions() {
      return [
        { token: 'hash-bad', ipHash: 'bad-ip' },
        { token: 'hash-good', ipHash: 'good-ip' },
      ];
    },
    async invalidateSessionsByIp(userId, ipHash) { invalidated.push([userId, ipHash]); return 1; },
  };
  const service = new AccountRecoveryService({
    db,
    config: {},
    logger: { warn: () => {} },
    realtime: { closeUserSession(userId, tokenHash) { closed.push([Number(userId), tokenHash]); } },
  });
  const result = await service.decideRecovery({ user: { id: 42 }, requestId: 'r1', decision: 'block' });
  assert.equal(result.status, 'blocked');
  assert.deepEqual(invalidated, [[42, 'bad-ip']]);
  assert.deepEqual(closed, [[42, 'hash-bad']]);
});

test('同一IPのセッションをまとめて切断すると対象全ての接続が閉じられる', async (t) => {
  const db = new InMemoryAdapter();
  const user = await db.createUser({ name: 'owner' });
  const sessionManager = new SessionManager({ dbAdapter: db });
  const ipHash = 'ip-hash-1';
  const first = await sessionManager.createSession(user.id, { ipHash });
  const second = await sessionManager.createSession(user.id, { ipHash });
  await db.trustLoginIp(user.id, { ipHash, ipMasked: '192.0.2.*' });
  const calls = [];
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.locals.realtime = {
    closeUserSession(userId, tokenHash) { calls.push(tokenHash); },
    closeUser() {},
  };
  app.use('/auth', authRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => server.close());
  const res = await fetch(`http://127.0.0.1:${server.address().port}/auth/sessions/${first.id}/revoke-ip`, {
    method: 'POST',
    headers: { authorization: `Bearer ${second.token}`, 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(res.status, 200, JSON.stringify(await res.clone().json().catch(() => null)));
  assert.deepEqual(
    [...calls].sort(),
    [SessionManager.hashToken(first.token), SessionManager.hashToken(second.token)].sort(),
  );
});
