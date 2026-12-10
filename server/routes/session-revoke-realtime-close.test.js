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

test('記憶アカウントの解除でそのセッションの接続も閉じられる', async (t) => {
  const ctx = await setupRoute(t);
  const { setRememberedAccountsCookie } = require('../services/auth/RememberedAccountService');
  let cookie = '';
  setRememberedAccountsCookie(
    { cookie(name, value) { cookie = `${name}=${encodeURIComponent(value)}`; }, clearCookie() {} },
    [{ token: ctx.first.token, userId: ctx.user.id }],
  );
  const res = await fetch(`${ctx.base}/auth/accounts/${ctx.user.id}`, {
    method: 'DELETE',
    headers: { cookie },
  });
  assert.equal(res.status, 200);
  assert.deepEqual(ctx.calls.map((call) => call.tokenHash), [SessionManager.hashToken(ctx.first.token)]);
});

test('ログアウトで記憶済みの別セッションの接続も閉じられる', async (t) => {
  const ctx = await setupRoute(t);
  const { setRememberedAccountsCookie } = require('../services/auth/RememberedAccountService');
  let cookie = '';
  setRememberedAccountsCookie(
    { cookie(name, value) { cookie = `${name}=${encodeURIComponent(value)}`; }, clearCookie() {} },
    [
      { token: ctx.first.token, userId: ctx.user.id },
      { token: ctx.second.token, userId: ctx.user.id },
    ],
  );
  const res = await fetch(`${ctx.base}/auth/logout`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ctx.first.token}`, cookie, 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(res.status, 200);
  assert.deepEqual(
    ctx.calls.map((call) => call.tokenHash).sort(),
    [SessionManager.hashToken(ctx.first.token), SessionManager.hashToken(ctx.second.token)].sort(),
  );
});

test('Botトークンの失効でそのトークンの接続が閉じられる', async (t) => {
  const ctx = await setupRoute(t);
  const BotTokenManager = require('../services/auth/BotTokenManager');
  const created = await new BotTokenManager({ dbAdapter: ctx.db }).createBotToken(ctx.user.id, { name: 'bot' });
  const res = await fetch(`${ctx.base}/auth/bot-tokens/${created.tokenId}`, {
    method: 'DELETE',
    headers: { authorization: `Bearer ${ctx.first.token}` },
  });
  assert.equal(res.status, 200);
  assert.deepEqual(ctx.calls.map((call) => call.tokenHash), [`bot:${created.tokenId}`]);
});

test('連携アプリの解除とスコープ変更でそのアプリの接続が閉じられる', async (t) => {
  const db = new InMemoryAdapter();
  const user = await db.createUser({ name: 'owner' });
  const sessionManager = new SessionManager({ dbAdapter: db });
  const session = await sessionManager.createSession(user.id, {});
  const authorized = await db.createAuthorizedApp(
    user.id, 'app-1', 'app-token-hash', 'App', null, ['spaces:use', 'continuous_access'], 'access-1', 'hash-1',
  );
  const calls = [];
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.locals.realtime = {
    closeUserSession(userId, tokenHash) { calls.push([Number(userId), tokenHash]); },
    closeUser() {},
  };
  app.use('/nyaitter-auth', require('./nyaitterAuth'));
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { authorization: `Bearer ${session.token}`, 'content-type': 'application/json' };

  const patched = await fetch(`${base}/nyaitter-auth/authorized-apps/${authorized.id}`, {
    method: 'PATCH', headers, body: JSON.stringify({ scopes: ['continuous_access'] }),
  });
  assert.equal(patched.status, 200, await patched.clone().text());
  const deleted = await fetch(`${base}/nyaitter-auth/authorized-apps/${authorized.id}`, {
    method: 'DELETE', headers,
  });
  assert.equal(deleted.status, 200, await deleted.clone().text());
  assert.deepEqual(calls, [
    [user.id, `app-auth:${authorized.id}`],
    [user.id, `app-auth:${authorized.id}`],
  ]);
});
