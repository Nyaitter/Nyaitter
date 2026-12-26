'use strict';

// インポスターの共同運用メンバーを外したら、そのメンバーが切り替え済みの
// インポスターセッションで操作を続けられないことの回帰テスト。
// セッションはインポスター自身のものとして発行されるため、メンバー削除時に
// インポスターのセッションをまとめて無効化しないと権限が残り続ける。
// あわせて、インポスターとして切り替えたセッション自体が owner 相当として
// メンバー管理できてしまう（editor が manager を追加できる）問題も防ぐ。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const impostersRouter = require('./imposters');

async function setup(t) {
  const db = new InMemoryAdapter();
  const parent = await db.createUser({ name: 'parent' });
  const editor = await db.createUser({ name: 'editor' });
  const accomplice = await db.createUser({ name: 'accomplice' });
  const imposter = await db.createUser({
    name: 'imposter',
    auth_provider: 'imposter',
    settings: { imposter: { parent_id: parent.id, members: [{ user_id: editor.id, role: 'editor' }] } },
  });
  const sessionManager = new SessionManager({ dbAdapter: db });
  const parentSession = await sessionManager.createSession(parent.id, {});
  const imposterSession = await sessionManager.createSession(imposter.id, {});
  const closed = [];
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.locals.realtime = { closeUser(userId) { closed.push(Number(userId)); } };
  app.use('/imposters', impostersRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => server.close());
  return {
    db, parent, editor, accomplice, imposter, sessionManager,
    parentSession, imposterSession, closed,
    base: `http://127.0.0.1:${server.address().port}`,
  };
}

test('インポスターとして切り替えたセッションではメンバーを管理できない', async (t) => {
  const ctx = await setup(t);
  const res = await fetch(`${ctx.base}/imposters/${ctx.imposter.id}/members`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ctx.imposterSession.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ user_id: ctx.accomplice.id, role: 'manager' }),
  });
  assert.equal(res.status, 403);
  const stored = await ctx.db.getUserById(ctx.imposter.id);
  assert.deepEqual(stored.settings.imposter.members, [{ user_id: ctx.editor.id, role: 'editor' }]);

  // 親アカウント自身のセッションでは従来どおり管理できる。
  const ok = await fetch(`${ctx.base}/imposters/${ctx.imposter.id}/members`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ctx.parentSession.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ user_id: ctx.accomplice.id, role: 'editor' }),
  });
  assert.equal(ok.status, 200);
});

test('メンバーを外すとインポスターの既存セッションと接続が切れる', async (t) => {
  const ctx = await setup(t);
  const res = await fetch(`${ctx.base}/imposters/${ctx.imposter.id}/members/${ctx.editor.id}`, {
    method: 'DELETE',
    headers: { authorization: `Bearer ${ctx.parentSession.token}` },
  });
  assert.equal(res.status, 200);
  assert.equal(await ctx.sessionManager.validateToken(ctx.imposterSession.token), null);
  assert.deepEqual(ctx.closed, [ctx.imposter.id]);
  // 親自身のセッションは巻き添えにならない。
  assert.ok(await ctx.sessionManager.validateToken(ctx.parentSession.token));
});

test('メンバーでないユーザーの削除ではセッションを切らない', async (t) => {
  const ctx = await setup(t);
  const res = await fetch(`${ctx.base}/imposters/${ctx.imposter.id}/members/${ctx.accomplice.id}`, {
    method: 'DELETE',
    headers: { authorization: `Bearer ${ctx.parentSession.token}` },
  });
  assert.equal(res.status, 200);
  assert.ok(await ctx.sessionManager.validateToken(ctx.imposterSession.token));
  assert.deepEqual(ctx.closed, []);
});

test('共同運用メンバーのアカウント削除でインポスターのセッションが切れ、メンバーからも外れる', async (t) => {
  const ctx = await setup(t);
  const editorSession = await ctx.sessionManager.createSession(ctx.editor.id, {});
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = ctx.db;
  app.locals.realtime = { closeUser(userId) { ctx.closed.push(Number(userId)); } };
  app.use('/users', require('./users'));
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { authorization: `Bearer ${editorSession.token}`, 'content-type': 'application/json' };
  const prepared = await fetch(`${base}/users/me/account/delete/prepare`, { method: 'POST', headers, body: '{}' });
  assert.equal(prepared.status, 200, await prepared.clone().text());
  const { confirmation_token: confirmationToken } = await prepared.json();
  const deleted = await fetch(`${base}/users/me/account`, {
    method: 'DELETE', headers, body: JSON.stringify({ confirmation_token: confirmationToken }),
  });
  assert.equal(deleted.status, 200, await deleted.clone().text());
  assert.equal(await ctx.sessionManager.validateToken(ctx.imposterSession.token), null);
  const stored = await ctx.db.getUserById(ctx.imposter.id);
  assert.deepEqual(stored.settings.imposter.members, []);
});
