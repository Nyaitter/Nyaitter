'use strict';

// 直接アップロード（PUT）でも、通常アップロードと同じストレージ容量上限が
// 効くことの回帰テスト。保存先キーから所有者が分かる以上、フォルダ指定の
// 有無で上限を素通りできてはならない。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const ImageNormalizingStorageAdapter = require('../adapters/storage/ImageNormalizingStorageAdapter');
const uploadsRouter = require('./uploads');

function fakeInner(usedBytes) {
  const stored = new Map();
  return {
    stored,
    async getUsage() { return usedBytes; },
    async read(key) {
      if (!stored.has(key)) throw Object.assign(new Error('not found'), { code: 'ENOENT' });
      return { buffer: stored.get(key), contentType: 'application/octet-stream' };
    },
    async uploadToId(params) {
      stored.set(params.key, params.file);
      return { id: params.key, key: params.key };
    },
    async upload(params) {
      stored.set('attachments/1/new.bin', params.file);
      return { id: 'attachments/1/new.bin' };
    },
  };
}

test('フォルダ指定のない uploadToId でも所有者の容量上限が効く', async () => {
  const inner = fakeInner(1024 * 1024);
  const storage = new ImageNormalizingStorageAdapter(inner, {}, { userQuotaMB: 1 });
  await assert.rejects(
    () => storage.uploadToId({
      file: Buffer.alloc(1024),
      id: 'attachments/7/file.bin',
      key: 'attachments/7/file.bin',
      contentType: 'application/octet-stream',
      fileName: 'file.bin',
    }),
    (error) => error.code === 'STORAGE_QUOTA_EXCEEDED',
  );
  assert.equal(inner.stored.size, 0);
});

test('容量に余裕がある直接アップロードは従来どおり保存できる', async () => {
  const inner = fakeInner(0);
  const storage = new ImageNormalizingStorageAdapter(inner, {}, { userQuotaMB: 1 });
  const result = await storage.uploadToId({
    file: Buffer.alloc(1024),
    id: 'attachments/7/file.bin',
    key: 'attachments/7/file.bin',
    contentType: 'application/octet-stream',
    fileName: 'file.bin',
  });
  assert.equal(result.key, 'attachments/7/file.bin');
  assert.equal(inner.stored.size, 1);
});

test('所有者フォルダでない保存先への複製は容量上限の対象にしない', async () => {
  const inner = fakeInner(1024 * 1024);
  const storage = new ImageNormalizingStorageAdapter(inner, {}, { userQuotaMB: 1 });
  const result = await storage.uploadToId({
    file: Buffer.alloc(1024),
    id: 'moderation-reports/1-abc/file.bin',
    key: 'moderation-reports/1-abc/file.bin',
    contentType: 'application/octet-stream',
    fileName: 'file.bin',
  });
  assert.equal(result.key, 'moderation-reports/1-abc/file.bin');
});

test('PUT 直接アップロードが容量上限を超えたら 413 を返す', async (t) => {
  const db = new InMemoryAdapter();
  const user = await db.createUser({ name: 'uploader' });
  const session = await new SessionManager({ dbAdapter: db }).createSession(user.id, {});
  const inner = fakeInner(Number.MAX_SAFE_INTEGER);
  const storage = new ImageNormalizingStorageAdapter(inner, {}, { userQuotaMB: 1 });
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.locals.storageAdapter = storage;
  app.use('/uploads', uploadsRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => server.close());
  const key = `attachments/${user.id}/file.bin`;
  const res = await fetch(`http://127.0.0.1:${server.address().port}/uploads/${key}`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${session.token}`, 'content-type': 'application/octet-stream' },
    body: Buffer.alloc(1024),
  });
  assert.equal(res.status, 413, await res.text());
  assert.equal(inner.stored.size, 0);
});

test('画像の正規化が満杯のとき 73 件目は 503 で即座に断られる', async () => {
  const inner = fakeInner(0);
  const storage = new ImageNormalizingStorageAdapter(inner, {}, { userQuotaMB: 4096 });
  // 1x1 の PNG。同期ループで 73 件を投げると、ゲートの 8 実行枠と
  // 64 件の待ち行列が埋まる前に解放されることはない。
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=',
    'base64',
  );
  const jobs = Array.from({ length: 73 }, (_, i) => storage.upload({
    file: png, contentType: 'image/png', fileName: 'tiny.png',
    folder: 'attachments/1', key: `attachments/1/tiny-${i}.png`,
  }));
  const results = await Promise.allSettled(jobs);
  const rejected = results.filter((r) => r.status === 'rejected');
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].reason.statusCode, 503);
  assert.equal(rejected[0].reason.code, 'IMAGE_GENERATION_BUSY');
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 72);
});
