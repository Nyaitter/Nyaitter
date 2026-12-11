'use strict';

// 第71ラウンドC: 署名なしカーソルの offset 迂回、壊れた Cookie の
// デコード例外、settings:null での無応答の回帰テスト。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const { getCookieValue, readRememberedAccounts } = require('../services/auth/RememberedAccountService');
const { encodeSignedCursor, decodeSignedCursor } = require('../utils/signedCursor');
const { requestFeatures } = require('../utils/featureAccess');

async function setup() {
  const db = new InMemoryAdapter();
  const owner = await db.createUser({ name: 'owner' });
  const session = await new SessionManager({ dbAdapter: db }).createSession(owner.id, {});
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('/groups', require('./groups'));
  app.use('/users', require('./users'));
  app.use('/auth', require('./auth'));
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const auth = { authorization: `Bearer ${session.token}`, 'content-type': 'application/json' };
  return { db, owner, session, server, base, auth };
}

test('壊れた Cookie でも例外にならず生の値を返す', () => {
  assert.equal(getCookieValue({ headers: { cookie: 'nyaitter_session=%zz' } }, 'nyaitter_session'), '%zz');
  assert.deepEqual(readRememberedAccounts({ headers: { cookie: 'nyaitter_accounts=%zz' } }), []);
});

test('壊れたパスの機能判定でも例外にならない', () => {
  assert.deepEqual(requestFeatures({ method: 'POST', originalUrl: '/posts/%zz' }, '/'), ['write', 'posts']);
});

test('署名カーソルは改変と未署名を受け付けない', () => {
  const cursor = encodeSignedCursor('gvis1.', { o: 100000000, n: 0 });
  assert.equal(decodeSignedCursor('gvis1.', cursor).o, 100000000);
  const forged = 'gvis1.' + Buffer.from(JSON.stringify({ o: 100000000, n: 0 })).toString('base64url');
  assert.equal(decodeSignedCursor('gvis1.', forged), null);
  const tampered = cursor.replace(/.$/, cursor.endsWith('a') ? 'b' : 'a');
  assert.equal(decodeSignedCursor('gvis1.', tampered), null);
  assert.equal(decodeSignedCursor('grec1.', cursor), null);
});

test('偽造カーソルの offset はアダプタへ渡らない', async (t) => {
  const ctx = await setup();
  t.after(() => ctx.server.close());
  const created = await fetch(`${ctx.base}/groups`, {
    method: 'POST', headers: ctx.auth,
    body: JSON.stringify({ name: 'g', description: '', visibility: 'open' }),
  });
  const group = (await created.json()).group;
  const offsets = [];
  const original = ctx.db.getGroupPostIds.bind(ctx.db);
  ctx.db.getGroupPostIds = async (groupId, options) => {
    offsets.push(options.offset);
    return original(groupId, options);
  };
  const forged = 'gvis1.' + Buffer.from(JSON.stringify({ c: null, b: null, o: 100000000, n: 0 })).toString('base64url');
  const res = await fetch(`${ctx.base}/groups/${group.id}/posts?order=oldest&cursor=${encodeURIComponent(forged)}`, { headers: ctx.auth });
  assert.equal(res.status, 200);
  assert.ok(offsets.length > 0);
  assert.ok(offsets.every((offset) => offset === 0), `offsets=${offsets}`);
});

test('発行されたカーソルではページングが進む', async (t) => {
  const ctx = await setup();
  t.after(() => ctx.server.close());
  const created = await fetch(`${ctx.base}/groups`, {
    method: 'POST', headers: ctx.auth,
    body: JSON.stringify({ name: 'g', description: '', visibility: 'open' }),
  });
  const group = (await created.json()).group;
  for (let i = 0; i < 5; i += 1) {
    await ctx.db.createPost({ userId: ctx.owner.id, content: `p${i}`, groupId: group.id });
  }
  const first = await fetch(`${ctx.base}/groups/${group.id}/posts?order=oldest&limit=2`, { headers: ctx.auth });
  const firstBody = await first.json();
  assert.equal(first.status, 200, JSON.stringify(firstBody));
  assert.equal(firstBody.posts.length, 2);
  assert.ok(firstBody.next_cursor);
  const second = await fetch(`${ctx.base}/groups/${group.id}/posts?order=oldest&limit=2&cursor=${encodeURIComponent(firstBody.next_cursor)}`, { headers: ctx.auth });
  const secondBody = await second.json();
  assert.equal(second.status, 200, JSON.stringify(secondBody));
  assert.equal(secondBody.posts.length, 2);
  const firstIds = new Set(firstBody.posts.map((post) => post.id));
  assert.ok(secondBody.posts.every((post) => !firstIds.has(post.id)));
});

test('settings:null は無応答にならず 400 を返す', async (t) => {
  const ctx = await setup();
  t.after(() => ctx.server.close());
  const res = await fetch(`${ctx.base}/users/me`, {
    method: 'PUT', headers: ctx.auth,
    body: JSON.stringify({ settings: null }),
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(res.status, 400);
});

test('壊れた Cookie でもログアウトできる', async (t) => {
  const ctx = await setup();
  t.after(() => ctx.server.close());
  const res = await fetch(`${ctx.base}/auth/logout`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: 'nyaitter_session=%zz; nyaitter_accounts=%zz' },
    body: '{}',
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(res.status, 200);
});

test('二重エンコードされた壊れたアップロードIDは 400 を返す', async (t) => {
  const ctx = await setup();
  t.after(() => ctx.server.close());
  const app = express();
  app.locals.dbAdapter = ctx.db;
  app.locals.storageAdapter = { uploadToId: async () => ({ success: true }) };
  app.use('/uploads', require('./uploads'));
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => server.close());
  const res = await fetch(`http://127.0.0.1:${server.address().port}/uploads/%25zz`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${ctx.session.token}`, 'content-type': 'application/octet-stream' },
    body: Buffer.from('x'),
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(res.status, 400);
});
