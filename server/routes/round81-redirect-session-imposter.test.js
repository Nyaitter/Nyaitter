'use strict';

// 第81ラウンドC: プロトコル相対URLへのオープンリダイレクト、期限切れ
// セッションの記憶済みアカウントキャッシュ残留、インポスター切替済み
// セッションによる連携許可とアカウント削除を防ぐ。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const {
  setRememberedAccountsCookie,
  getValidRememberedAccounts,
} = require('../services/auth/RememberedAccountService');
const { toLocalRedirectPath } = require('../utils/nyaitterAddress');
const authRouter = require('./auth');
const usersRouter = require('./users');
const impostersRouter = require('./imposters');
const nyaitterAuthRouter = require('./nyaitterAuth');

async function setup(t) {
  const db = new InMemoryAdapter();
  const parent = await db.createUser({ name: 'parent' });
  const editor = await db.createUser({ name: 'editor' });
  const imposter = await db.createUser({
    name: 'imposter',
    auth_provider: 'imposter',
    settings: { imposter: { parent_id: parent.id, members: [{ user_id: editor.id, role: 'editor' }] } },
  });
  const otherImposter = await db.createUser({
    name: 'other-imposter',
    auth_provider: 'imposter',
    settings: { imposter: { parent_id: parent.id, members: [{ user_id: imposter.id, role: 'editor' }] } },
  });
  const sessionManager = new SessionManager({ dbAdapter: db });
  const parentSession = await sessionManager.createSession(parent.id, {});
  const editorSession = await sessionManager.createSession(editor.id, {});
  const imposterSession = await sessionManager.createSession(imposter.id, {});
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('/auth', authRouter);
  app.use('/users', usersRouter);
  app.use('/imposters', impostersRouter);
  app.use('/nyaitter-auth', nyaitterAuthRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => server.close());
  return {
    db, parent, editor, imposter, otherImposter, sessionManager,
    parentSession, editorSession, imposterSession,
    base: `http://127.0.0.1:${server.address().port}`,
  };
}

function rememberedCookie(accounts) {
  let value = null;
  const res = {
    cookie: (name, cookieValue) => { value = cookieValue; },
    clearCookie: () => {},
  };
  setRememberedAccountsCookie(res, accounts);
  return `nyaitter_accounts=${encodeURIComponent(value)}`;
}

test('リダイレクト先は先頭のスラッシュが重なっても同一オリジン内に閉じる', () => {
  assert.equal(toLocalRedirectPath('//evil.example/x'), '/evil.example/x');
  assert.equal(toLocalRedirectPath('///evil.example/x'), '/evil.example/x');
  assert.equal(toLocalRedirectPath('/\\evil.example/x'), '/evil.example/x');
  assert.equal(toLocalRedirectPath('\\\\evil.example/x'), '/evil.example/x');
  assert.equal(toLocalRedirectPath('/foo/bar'), '/foo/bar');
  assert.equal(toLocalRedirectPath(''), '/');
  assert.equal(toLocalRedirectPath(null), '/');
});

test('期限切れセッションは記憶済みアカウントのキャッシュから返らない', async (t) => {
  const ctx = await setup(t);
  const cookie = rememberedCookie([{ token: ctx.parentSession.token, userId: ctx.parent.id }]);
  const req = { headers: { cookie } };
  // キャッシュ寿命より先にセッション自体が期限切れになる場合。
  const stored = [...ctx.db.sessions.values()]
    .find((session) => session.token === SessionManager.hashToken(ctx.parentSession.token));
  stored.expiresAt = new Date(Date.now() + 50).toISOString();

  const before = await getValidRememberedAccounts(req, ctx.db);
  assert.equal(before.length, 1);

  await new Promise((resolve) => setTimeout(resolve, 90));
  const after = await getValidRememberedAccounts(req, ctx.db);
  assert.deepEqual(after, []);
});

test('インポスター切替済みセッションでもBotトークンを発行・一覧・削除できる', async (t) => {
  const ctx = await setup(t);
  const headers = {
    authorization: `Bearer ${ctx.imposterSession.token}`,
    'content-type': 'application/json',
  };
  const mint = await fetch(`${ctx.base}/auth/bot-tokens`, {
    method: 'POST', headers, body: JSON.stringify({ name: 'imposter-minted' }),
  });
  assert.equal(mint.status, 200);
  const minted = await mint.json();
  assert.ok(minted.token);

  const list = await fetch(`${ctx.base}/auth/bot-tokens`, { headers });
  assert.equal(list.status, 200);
  assert.deepEqual((await list.json()).tokens.map((token) => token.tokenId), [minted.tokenId]);

  const removed = await fetch(`${ctx.base}/auth/bot-tokens/${minted.tokenId}`, {
    method: 'DELETE', headers,
  });
  assert.equal(removed.status, 200);
});

test('インポスター切替済みセッションでは連携許可を承認できない', async (t) => {
  const ctx = await setup(t);
  const headers = {
    authorization: `Bearer ${ctx.imposterSession.token}`,
    'content-type': 'application/json',
  };
  const approve = await fetch(`${ctx.base}/nyaitter-auth/approve`, {
    method: 'POST', headers, body: JSON.stringify({ request_id: 'missing' }),
  });
  assert.equal(approve.status, 403);
});

test('インポスター切替済みセッションではアカウントを削除できない', async (t) => {
  const ctx = await setup(t);
  const headers = {
    authorization: `Bearer ${ctx.imposterSession.token}`,
    'content-type': 'application/json',
  };
  const prepare = await fetch(`${ctx.base}/users/me/account/delete/prepare`, {
    method: 'POST', headers, body: '{}',
  });
  assert.equal(prepare.status, 403);
  const remove = await fetch(`${ctx.base}/users/me/account`, {
    method: 'DELETE', headers, body: JSON.stringify({ confirmation_token: 'x' }),
  });
  assert.equal(remove.status, 403);
  assert.ok(await ctx.db.getUserById(ctx.imposter.id));
});

test('インポスターを共同運用者にできず、切替の連鎖もできない', async (t) => {
  const ctx = await setup(t);
  const add = await fetch(`${ctx.base}/imposters/${ctx.imposter.id}/members`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ctx.parentSession.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ user_id: ctx.otherImposter.id, role: 'editor' }),
  });
  assert.equal(add.status, 400);

  // 既存データでインポスターがメンバーになっていても、そのセッションを
  // 操作者として別のインポスターへは切り替えられない。
  const cookie = rememberedCookie([
    { token: ctx.imposterSession.token, userId: ctx.imposter.id },
    { token: ctx.editorSession.token, userId: ctx.editor.id },
  ]);
  const chained = await fetch(`${ctx.base}/auth/imposters/${ctx.otherImposter.id}/switch`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${ctx.editorSession.token}`,
      cookie,
      'content-type': 'application/json',
    },
    body: '{}',
  });
  assert.equal(chained.status, 403);

  // 実アカウントのメンバーは従来どおり切り替えられる。
  const ownCookie = rememberedCookie([{ token: ctx.editorSession.token, userId: ctx.editor.id }]);
  const ok = await fetch(`${ctx.base}/auth/imposters/${ctx.imposter.id}/switch`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${ctx.editorSession.token}`,
      cookie: ownCookie,
      'content-type': 'application/json',
    },
    body: '{}',
  });
  assert.equal(ok.status, 200);
});
