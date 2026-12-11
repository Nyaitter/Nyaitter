'use strict';

process.env.TRUST_PROXY = 'true';

// 第70ラウンドC: 転送ヘッダー偽装、連携アプリのスコープ境界、
// D1 投票の他アダプタとの一致、一括配列の走査上限の回帰テスト。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { DatabaseSync } = require('node:sqlite');
const { test, before, after } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const NyaitterAuthManager = require('../services/auth/NyaitterAuthManager');
const { getClientIp } = require('../middleware/rateLimit');
const { getRequestLoginMetadata } = require('../services/auth/LoginSecurityService');
const { requiredScopesFor } = require('../middleware/appScopeGuard');

test('公開アドレスからの直接接続では X-Forwarded-For 由来の req.ip を採用しない', () => {
  // Express は trust proxy 有効時に req.ip へ X-Forwarded-For 先頭を入れる。
  const req = {
    headers: { 'x-forwarded-for': '198.51.100.9' },
    ip: '198.51.100.9',
    socket: { remoteAddress: '8.8.8.8' },
  };
  assert.equal(getClientIp(req), '8.8.8.8');
  const metadata = getRequestLoginMetadata({
    ...req,
    get: () => '',
  });
  assert.equal(metadata.ipMasked, '8.8.8.*');
});

test('信頼できる前段プロキシ経由では転送された接続元を採用する', () => {
  const req = {
    headers: { 'cf-connecting-ip': '198.51.100.9' },
    ip: '198.51.100.9',
    socket: { remoteAddress: '127.0.0.1' },
  };
  assert.equal(getClientIp(req), '198.51.100.9');
});

let server;
let base;
let db;
let ownerId;
let sessionToken;
let profileAppToken;
let writeAppToken;
let lockedPostId;

async function makeAppToken(appId, scopes) {
  const manager = new NyaitterAuthManager({ dbAdapter: db });
  const request = await manager.createAuthorizationRequest({
    app_id: appId,
    api_token: `token-${appId}`,
    name: appId,
    redirect_uri: 'https://example.com/callback',
    scopes: [...scopes, 'continuous_access'],
  }, null);
  const approved = await manager.approveAuthorization(request.request_id, ownerId, [...scopes, 'continuous_access']);
  const exchanged = await manager.exchangeCodeForToken(
    { app_id: appId, api_token: `token-${appId}`, code: approved.code },
    db,
  );
  assert.ok(exchanged.access_token);
  return exchanged.access_token;
}

before(async () => {
  db = new InMemoryAdapter();
  const owner = await db.createUser({ scid: 'owner70', name: 'Owner70', auth_provider: 'scratch' });
  ownerId = owner.id;
  const other = await db.createUser({ scid: 'other70', name: 'Other70', auth_provider: 'scratch' });
  await db.updateUserProfile(ownerId, { block: [other.id] });
  const locked = await db.createPost({ userId: ownerId, content: 'locked secret 70', lock: true });
  lockedPostId = locked.id;

  const session = await new SessionManager({ dbAdapter: db }).createSession(ownerId, {});
  sessionToken = session.token;
  profileAppToken = await makeAppToken('app-profile-70', ['profile:read']);
  writeAppToken = await makeAppToken('app-write-70', ['posts:write']);
  // 承認時に自動で付く profile:read を設定画面相当の更新で外す。
  const manager = new NyaitterAuthManager({ dbAdapter: db });
  const apps = await manager.getUserAuthorizedApps(ownerId, db);
  const writeApp = apps.find((app) => app.app_id === 'app-write-70');
  await manager.updateAuthorizedAppScopes(writeApp.id, ownerId, ['posts:write', 'continuous_access'], db);

  const app = express();
  app.use(express.json({ limit: '10mb' }));
  app.locals.dbAdapter = db;
  app.locals.storageAdapter = { deleteMany: async () => {}, delete: async () => {} };
  app.use('/auth', require('./auth'));
  app.use('/nyaitter-auth', require('./nyaitterAuth'));
  app.use('/ui', require('./ui'));
  app.use('/url-cards', require('./urlCards'));
  app.use('/uploads', require('./uploads'));
  app.use('/polls', require('./polls'));
  server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

async function call(method, requestPath, token, body) {
  const res = await fetch(base + requestPath, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

test('profile:read の連携アプリは /auth/me で通知・ブロック一覧を受け取らない', async () => {
  const res = await call('GET', '/auth/me', profileAppToken);
  assert.equal(res.status, 200);
  assert.equal(res.data.user.id, ownerId);
  assert.deepEqual(res.data.user.notice, []);
  assert.deepEqual(res.data.user.block, []);
  assert.deepEqual(res.data.user.mute, []);
  assert.equal(res.data.user.dm_unread_count, 0);

  const bySession = await call('GET', '/auth/me', sessionToken);
  assert.equal(bySession.status, 200);
  assert.ok(Array.isArray(bySession.data.user.notice));
});

test('profile:read のない連携アプリは /auth/me と userinfo を使えない', async () => {
  assert.equal((await call('GET', '/auth/me', writeAppToken)).status, 403);
  assert.equal((await call('GET', '/nyaitter-auth/userinfo', writeAppToken)).status, 403);
  assert.equal((await call('GET', '/nyaitter-auth/userinfo', profileAppToken)).status, 200);
});

test('連携アプリは未読集計 /ui/summary を使えない', async () => {
  assert.equal((await call('GET', '/ui/summary', profileAppToken)).status, 403);
  assert.equal((await call('GET', '/ui/summary', sessionToken)).status, 200);
});

test('posts:read のない連携アプリは URL カードで鍵付き投稿を読めない', async () => {
  const url = encodeURIComponent(`https://example.com/posts/${lockedPostId}`);
  const byApp = await call('GET', `/url-cards?url=${url}`, profileAppToken);
  assert.equal(byApp.status, 200);
  assert.notEqual(byApp.data.card?.type, 'nyaitter_post');
  const bySession = await call('GET', `/url-cards?url=${url}`, sessionToken);
  assert.equal(bySession.data.card?.type, 'nyaitter_post');
});

test('アップロード一括削除は上限を超える配列を走査前に弾く', async () => {
  const fileIds = Array.from({ length: 60000 }, () => `attachments/${ownerId}/f.png`);
  const res = await call('DELETE', '/uploads', sessionToken, { fileIds });
  assert.equal(res.status, 400);
});

test('投票の選択肢配列は上限を超えると弾かれる', async () => {
  const post = await db.createPost({ userId: ownerId, content: 'poll host 70' });
  const poll = await db.createPoll({
    postId: post.id,
    userId: ownerId,
    title: 'q',
    options: [{ id: 1, text: 'a' }, { id: 2, text: 'b' }],
    allowMultiple: false,
    allowOther: false,
  });
  const optionIds = Array.from({ length: 60000 }, () => 1);
  const res = await call('POST', `/polls/${poll.id}/vote`, sessionToken, { option_ids: optionIds });
  assert.equal(res.status, 400);
});

function d1Binding(sqlite) {
  return {
    prepare(sql) {
      let args = [];
      return {
        bind(...values) { args = values; return this; },
        async run() {
          const info = sqlite.prepare(sql).run(...args);
          return { meta: { changes: info.changes, last_row_id: Number(info.lastInsertRowid) } };
        },
        async all() { return { results: sqlite.prepare(sql).all(...args) }; },
        async first() { return sqlite.prepare(sql).get(...args) || null; },
      };
    },
    async batch(statements) {
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      return results;
    },
  };
}

test('D1 の投票は存在しない選択肢・重複・単一選択の複数指定を他アダプタと揃える', async () => {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE polls (
      id INTEGER PRIMARY KEY, post_id INTEGER NOT NULL, user_id INTEGER NOT NULL,
      title TEXT NOT NULL, options TEXT NOT NULL, allow_multiple INTEGER NOT NULL DEFAULT 0,
      allow_other INTEGER NOT NULL DEFAULT 0, show_results_before_voting INTEGER NOT NULL DEFAULT 1,
      expires_at TEXT, closed INTEGER NOT NULL DEFAULT 0, closed_notified INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE TABLE poll_votes (
      id INTEGER PRIMARY KEY, poll_id INTEGER NOT NULL, user_id INTEGER NOT NULL,
      option_id INTEGER NOT NULL, other_text TEXT, created_at TEXT NOT NULL
    );
  `);
  sqlite.prepare(
    'INSERT INTO polls (id, post_id, user_id, title, options, allow_multiple, allow_other, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(1, 10, 1, 'q', JSON.stringify([{ id: 1, text: 'a' }, { id: 2, text: 'b' }]), 0, 0, new Date().toISOString());

  const workerUrl = pathToFileURL(path.join(__dirname, '../../workers/d1-proxy/src/index.js')).href;
  const worker = (await import(workerUrl)).default;
  const env = { DB: d1Binding(sqlite), AUTH_TOKEN: 'test-token' };
  async function vote(body) {
    const response = await worker.fetch(new Request('https://d1-proxy.test/polls/1/vote', {
      method: 'POST',
      headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }), env, {});
    return { status: response.status, body: await response.json() };
  }

  // 存在しない選択肢だけでは投票にならず、既存の投票も消えない。
  sqlite.prepare('INSERT INTO poll_votes (id, poll_id, user_id, option_id, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(100, 1, 7, 1, new Date().toISOString());
  const invalid = await vote({ userId: 7, optionIds: [999] });
  assert.equal(invalid.status, 400);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS c FROM poll_votes WHERE user_id = 7').get().c, 1);

  // 重複と単一選択での複数指定は先頭の有効な1件だけになる。
  const dup = await vote({ userId: 8, optionIds: [2, 2, 1, 999] });
  assert.equal(dup.status, 200);
  const rows = sqlite.prepare('SELECT option_id FROM poll_votes WHERE user_id = 8').all();
  assert.deepEqual(rows.map((row) => row.option_id), [2]);
  assert.equal(dup.body.total_votes, 2);
});

test('リソース配下の特殊経路は中身に合ったスコープで判定する', () => {
  assert.deepEqual(requiredScopesFor('users', 'GET', '/me/blocks'), ['users:read', 'read:users']);
  assert.deepEqual(requiredScopesFor('users', 'GET', '/me/mutes'), ['users:read', 'read:users']);
  assert.deepEqual(requiredScopesFor('users', 'GET', '/me/status'), ['users:read', 'read:users']);
  assert.ok(requiredScopesFor('users', 'GET', '/5/scheduled').includes('posts:read'));
  assert.ok(requiredScopesFor('users', 'GET', '/5/posts').includes('posts:read'));
  assert.ok(requiredScopesFor('posts', 'POST', '/5/notes').includes('notes:write'));
  assert.ok(requiredScopesFor('posts', 'GET', '/5/notes').includes('notes:read'));
  assert.ok(requiredScopesFor('notes', 'POST', '/bulk').includes('notes:read'));
  assert.ok(requiredScopesFor('posts', 'POST', '/ids').includes('posts:read'));
});
