'use strict';

// 第93ラウンドC: 画像指定の型混同、グループカテゴリの長さ、
// DMメンバーの重複・型混同、アイコンキャッシュの件数上限。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const config = require('../config');
const { isAcceptableDesignatedImageValue } = require('../utils/designatedImage');
const usersRouter = require('./users');
const groupsRouter = require('./groups');
const dmRouter = require('./dm');

config.dm.e2eEnabled = false;

async function startApp(t, db, mount, locals = {}) {
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  Object.assign(app.locals, locals);
  mount(app);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
}

async function headers(db, userId) {
  const session = await new SessionManager({ dbAdapter: db }).createSession(userId, {});
  return { authorization: `Bearer ${session.token}`, 'content-type': 'application/json' };
}

test('画像指定は文字列以外を受け付けない', () => {
  assert.equal(isAcceptableDesignatedImageValue(['data:image/png;base64,xx'], 1), false);
  assert.equal(isAcceptableDesignatedImageValue([], 1), false);
  assert.equal(isAcceptableDesignatedImageValue(123, 1), false);
  assert.equal(isAcceptableDesignatedImageValue('data:image/png;base64,xx', 1), true);
  assert.equal(isAcceptableDesignatedImageValue(null, 1), true);
});

test('プロフィールとグループの画像に配列を保存できない', async (t) => {
  const db = new InMemoryAdapter();
  const user = await db.createUser({ name: 'user' });
  const base = await startApp(t, db, (app) => {
    app.use('/users', usersRouter);
    app.use('/groups', groupsRouter);
  });
  const auth = await headers(db, user.id);

  const profile = await fetch(`${base}/users/me`, {
    method: 'PUT', headers: auth,
    body: JSON.stringify({ icon_data: ['data:image/png;base64,xx'] }),
  });
  assert.equal(profile.status, 400);
  assert.ok(!Array.isArray((await db.getUserById(user.id)).icon_data));

  const group = await fetch(`${base}/groups`, {
    method: 'POST', headers: auth,
    body: JSON.stringify({ name: 'g', icon_data: [] }),
  });
  assert.equal(group.status, 400);
});

test('グループカテゴリに長さ上限がある', async (t) => {
  const db = new InMemoryAdapter();
  const user = await db.createUser({ name: 'user' });
  const base = await startApp(t, db, (app) => app.use('/groups', groupsRouter));
  const auth = await headers(db, user.id);

  const tooLong = await fetch(`${base}/groups`, {
    method: 'POST', headers: auth,
    body: JSON.stringify({ name: 'g', category: 'x'.repeat(10000) }),
  });
  assert.equal(tooLong.status, 400);

  const ok = await fetch(`${base}/groups`, {
    method: 'POST', headers: auth,
    body: JSON.stringify({ name: 'g2', category: '趣味' }),
  });
  assert.equal(ok.status, 201);
});

test('DMメンバー更新で重複と真偽値の化けが保存されない', async (t) => {
  const db = new InMemoryAdapter();
  const host = await db.createUser({ name: 'host' });
  const member = await db.createUser({ name: 'member' });
  const dm = await db.createGroupDm({ hostId: host.id, member: [host.id, member.id], title: 'g' });
  const base = await startApp(t, db, (app) => app.use('/dm', dmRouter));
  const auth = await headers(db, host.id);

  const dup = await fetch(`${base}/dm/${dm.id}`, {
    method: 'PUT', headers: auth,
    body: JSON.stringify({ member: [host.id, String(member.id), member.id] }),
  });
  assert.equal(dup.status, 200);
  const after = await db.getGroupDm(dm.id);
  assert.deepEqual([...after.member].sort((a, b) => a - b), [host.id, member.id].sort((a, b) => a - b));

  const bool = await fetch(`${base}/dm/${dm.id}`, {
    method: 'PUT', headers: auth,
    body: JSON.stringify({ member: [host.id, true] }),
  });
  assert.equal(bool.status, 400);
});

test('本人の保存キーを使うアイコンはハンドル解決だけで配信する', async (t) => {
  const db = new InMemoryAdapter();
  const user = await db.createUser({ name: 'Avatar' });
  const iconKey = `attachments/${user.id}/owned-avatar.gif`;
  await db.updateUserProfile(user.id, { handle_id: 'OwnedAvatar', icon_data: iconKey });
  const readHandle = t.mock.method(db, 'getUserByHandleId');
  const readUser = t.mock.method(db, 'getUserById');
  const readPool = t.mock.method(db, 'getImpostersByParentId');
  const keys = [];
  const storageAdapter = {
    async read(key) {
      keys.push(key);
      return { buffer: Buffer.from('GIF89a'), contentType: 'image/gif' };
    },
  };
  const base = await startApp(t, db, (app) => app.use('/users', usersRouter), { storageAdapter });
  const path = `${base}/users/@OwnedAvatar/icon`;
  const response = await fetch(path);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'GIF89a');
  const conditional = await fetch(path, { headers: { 'if-none-match': response.headers.get('etag') } });
  assert.equal(conditional.status, 304);
  assert.deepEqual(keys, [iconKey]);
  assert.equal(readHandle.mock.callCount(), 2);
  assert.equal(readUser.mock.callCount(), 0);
  assert.equal(readPool.mock.callCount(), 0);
});

test('アイコンキャッシュは小さい画像でも件数で頭打ちになる', async (t) => {
  const db = new InMemoryAdapter();
  const reads = new Map();
  const storage = {
    read: async (key) => {
      reads.set(key, (reads.get(key) || 0) + 1);
      return { buffer: Buffer.from('GIF89a'), contentType: 'image/gif' };
    },
  };
  const base = await startApp(t, db, (app) => app.use('/users', usersRouter), { storageAdapter: storage });

  const total = 600;
  const first = await db.createUser({ name: 'u0', icon_data: 'attachments/PLACEHOLDER/a.gif' });
  await db.updateUserProfile(first.id, { icon_data: `attachments/${first.id}/a.gif` });
  const firstKey = `attachments/${first.id}/a.gif`;
  await fetch(`${base}/users/${first.id}/icon`);
  assert.equal(reads.get(firstKey), 1);

  for (let i = 1; i < total; i += 1) {
    const user = await db.createUser({ name: `u${i}` });
    await db.updateUserProfile(user.id, { icon_data: `attachments/${user.id}/a.gif` });
    await fetch(`${base}/users/${user.id}/icon`);
  }

  // 件数上限を超えた分だけ古いものが追い出され、再取得で読み直される。
  await fetch(`${base}/users/${first.id}/icon`);
  assert.equal(reads.get(firstKey), 2);
});
