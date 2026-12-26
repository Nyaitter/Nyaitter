'use strict';

// 候補55: プレビュー／ダウンロードは添付先の可視性で認可する。
// ゲストや閲覧権限のない利用者は、鍵付き投稿・DM・グループ投稿・
// 下書きの添付をこの経路で取得できない。公開投稿の添付は従来どおり見える。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const sharp = require('sharp');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const config = require('../config');
const uploadsRouter = require('./uploads');

async function pngBuffer() {
  return sharp({ create: { width: 64, height: 64, channels: 3, background: { r: 200, g: 40, b: 40 } } }).png().toBuffer();
}

async function setup(t, storage) {
  uploadsRouter.clearPreviewCache();
  const db = new InMemoryAdapter();
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.locals.storageAdapter = storage;
  app.use('/uploads', uploadsRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => server.close());
  return { db, base: `http://127.0.0.1:${server.address().port}` };
}

async function authHeaders(db, userId) {
  const session = await new SessionManager({ dbAdapter: db }).createSession(userId, {});
  return { authorization: `Bearer ${session.token}` };
}

function memoryStorage(png) {
  let reads = 0;
  const files = new Map();
  return {
    reads: () => reads,
    put: (key) => files.set(key, png),
    read: async (key) => {
      reads += 1;
      if (!files.has(key)) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return { buffer: files.get(key), contentType: 'image/png' };
    },
  };
}

async function fetchBoth(base, key, headers = undefined) {
  const out = {};
  for (const route of ['preview', 'download']) {
    const res = await fetch(`${base}/uploads/${route}?file_id=${encodeURIComponent(key)}`, { headers });
    await res.arrayBuffer();
    out[route] = res.status;
  }
  return out;
}

test('ゲストは鍵付き投稿の添付をプレビュー／ダウンロードできない', async (t) => {
  const png = await pngBuffer();
  const storage = memoryStorage(png);
  const { db, base } = await setup(t, storage);
  const author = await db.createUser({ name: 'author' });
  const key = `attachments/${author.id}/locked.png`;
  storage.put(key);
  await db.createPost({
    userId: author.id, content: 'locked', lock: true,
    attachments: [{ id: 'a1', key, type: 'image', name: 'locked.png' }],
  });
  assert.deepEqual(await fetchBoth(base, key), { preview: 403, download: 403 });
  assert.equal(storage.reads(), 0);
});

test('公開投稿の添付はゲストにも従来どおり見える', async (t) => {
  const png = await pngBuffer();
  const storage = memoryStorage(png);
  const { db, base } = await setup(t, storage);
  const author = await db.createUser({ name: 'author' });
  const key = `attachments/${author.id}/public.png`;
  storage.put(key);
  await db.createPost({
    userId: author.id, content: 'public',
    attachments: [{ id: 'a1', key, type: 'image', name: 'public.png' }],
  });
  assert.deepEqual(await fetchBoth(base, key), { preview: 200, download: 200 });
  const publicPreview = await fetch(`${base}/uploads/preview?file_id=${encodeURIComponent(key)}`);
  await publicPreview.arrayBuffer();
  assert.equal(publicPreview.headers.get('cache-control'), 'public, no-cache, must-revalidate');
});

test('鍵付き投稿の添付は投稿者と相互フォローだけが見られる', async (t) => {
  const png = await pngBuffer();
  const storage = memoryStorage(png);
  const { db, base } = await setup(t, storage);
  const author = await db.createUser({ name: 'author' });
  const friend = await db.createUser({ name: 'friend' });
  const stranger = await db.createUser({ name: 'stranger' });
  await db.toggleFollow(author.id, friend.id);
  await db.toggleFollow(friend.id, author.id);
  const key = `attachments/${author.id}/locked2.png`;
  storage.put(key);
  await db.createPost({
    userId: author.id, content: 'locked', lock: true,
    attachments: [{ id: 'a1', key, type: 'image', name: 'locked2.png' }],
  });
  assert.deepEqual(await fetchBoth(base, key, await authHeaders(db, author.id)), { preview: 200, download: 200 });
  assert.deepEqual(await fetchBoth(base, key, await authHeaders(db, friend.id)), { preview: 200, download: 200 });
  assert.deepEqual(await fetchBoth(base, key, await authHeaders(db, stranger.id)), { preview: 403, download: 403 });
});

test('未添付のファイルは所有者だけが取得できる', async (t) => {
  const png = await pngBuffer();
  const storage = memoryStorage(png);
  const { db, base } = await setup(t, storage);
  const owner = await db.createUser({ name: 'owner' });
  const other = await db.createUser({ name: 'other' });
  const key = `attachments/${owner.id}/orphan.png`;
  storage.put(key);
  assert.deepEqual(await fetchBoth(base, key), { preview: 403, download: 403 });
  assert.deepEqual(await fetchBoth(base, key, await authHeaders(db, other.id)), { preview: 403, download: 403 });
  assert.deepEqual(await fetchBoth(base, key, await authHeaders(db, owner.id)), { preview: 200, download: 200 });
});

test('編集で外した添付は所有者以外に取得できない', async (t) => {
  const png = await pngBuffer();
  const storage = memoryStorage(png);
  const { db, base } = await setup(t, storage);
  const author = await db.createUser({ name: 'author' });
  const key = `attachments/${author.id}/detached.png`;
  storage.put(key);
  const post = await db.createPost({
    userId: author.id, content: 'with attachment',
    attachments: [{ id: 'a1', key, type: 'image', name: 'detached.png' }],
  });
  assert.deepEqual(await fetchBoth(base, key), { preview: 200, download: 200 });
  await db.updatePost(post.id, { attachments: [] });
  assert.deepEqual(await fetchBoth(base, key), { preview: 403, download: 403 });
  assert.deepEqual(await fetchBoth(base, key, await authHeaders(db, author.id)), { preview: 200, download: 200 });
});

test('DMの添付は参加者だけが見られる', async (t) => {
  const e2eEnabled = config.dm.e2eEnabled;
  config.dm.e2eEnabled = false;
  t.after(() => { config.dm.e2eEnabled = e2eEnabled; });
  const png = await pngBuffer();
  const storage = memoryStorage(png);
  const { db, base } = await setup(t, storage);
  const sender = await db.createUser({ name: 'sender' });
  const member = await db.createUser({ name: 'member' });
  const outsider = await db.createUser({ name: 'outsider' });
  const key = `attachments/${sender.id}/dm.png`;
  storage.put(key);
  const dm = await db.createGroupDm({ hostId: sender.id, member: [sender.id, member.id] });
  await db.appendToGroupDm(dm.id, {
    id: 'm1', type: 'user', userid: sender.id, content: 'hi',
    attachments: [{ id: key, name: 'dm.png', type: 'image' }],
  }, sender.id);
  assert.deepEqual(await fetchBoth(base, key), { preview: 403, download: 403 });
  assert.deepEqual(await fetchBoth(base, key, await authHeaders(db, member.id)), { preview: 200, download: 200 });
  assert.deepEqual(await fetchBoth(base, key, await authHeaders(db, outsider.id)), { preview: 403, download: 403 });
});

test('グループ投稿の添付はメンバーだけが見られる', async (t) => {
  const png = await pngBuffer();
  const storage = memoryStorage(png);
  const { db, base } = await setup(t, storage);
  const author = await db.createUser({ name: 'author' });
  const member = await db.createUser({ name: 'member' });
  const outsider = await db.createUser({ name: 'outsider' });
  const group = await db.createGroup({ id: 'g55', ownerId: author.id, name: 'g', visibility: 'private' });
  await db.createGroupMembership({ groupId: group.id, userId: author.id, status: 'active' });
  await db.createGroupMembership({ groupId: group.id, userId: member.id, status: 'active' });
  const key = `attachments/${author.id}/group.png`;
  storage.put(key);
  await db.createPost({
    userId: author.id, content: 'group post', groupId: group.id,
    attachments: [{ id: 'a1', key, type: 'image', name: 'group.png' }],
  });
  assert.deepEqual(await fetchBoth(base, key), { preview: 403, download: 403 });
  assert.deepEqual(await fetchBoth(base, key, await authHeaders(db, member.id)), { preview: 200, download: 200 });
  assert.deepEqual(await fetchBoth(base, key, await authHeaders(db, outsider.id)), { preview: 403, download: 403 });
});

test('非公開の添付のプレビューはキャッシュしない', async (t) => {
  const png = await pngBuffer();
  const storage = memoryStorage(png);
  const { db, base } = await setup(t, storage);
  const author = await db.createUser({ name: 'author' });
  const key = `attachments/${author.id}/nocache.png`;
  storage.put(key);
  await db.createPost({
    userId: author.id, content: 'locked', lock: true,
    attachments: [{ id: 'a1', key, type: 'image', name: 'nocache.png' }],
  });
  const headers = await authHeaders(db, author.id);
  const url = `${base}/uploads/preview?file_id=${encodeURIComponent(key)}`;
  for (let i = 0; i < 2; i += 1) {
    const res = await fetch(url, { headers });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'private, no-store');
    await res.arrayBuffer();
  }
  assert.equal(storage.reads(), 2);
});
