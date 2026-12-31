'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const { test } = require('node:test');
const express = require('express');
const sharp = require('sharp');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const uploadsRouter = require('./uploads');

async function setup(storage) {
  uploadsRouter.clearPreviewCache();
  const db = new InMemoryAdapter();
  const owner = await db.createUser({ name: 'owner' });
  const app = express();
  app.use(express.json());
  app.locals.storageAdapter = storage;
  app.locals.dbAdapter = db;
  app.use('/uploads', uploadsRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return { app, db, owner, server };
}

async function pngBuffer() {
  return sharp({ create: { width: 64, height: 64, channels: 3, background: { r: 200, g: 40, b: 40 } } }).png().toBuffer();
}

test('プレビューは同じファイルの再取得でストレージと変換を繰り返さない', async (t) => {
  const png = await pngBuffer();
  let reads = 0;
  const { app, db, owner, server } = await setup({ read: async () => { reads += 1; return { buffer: png, contentType: 'image/png' }; } });
  let hashes = 0;
  const etagFn = app.get('etag fn');
  app.set('etag', (body, encoding) => {
    hashes++;
    return etagFn(body, encoding);
  });
  t.after(() => server.close());
  const key = `attachments/${owner.id}/a.png`;
  await db.createPost({
    userId: owner.id, content: 'public',
    attachments: [{ id: 'a', key, type: 'image', name: 'a.png' }],
  });
  const url = `http://127.0.0.1:${server.address().port}/uploads/preview?file_id=${encodeURIComponent(key)}`;
  const bodies = [];
  let etag;
  for (let i = 0; i < 3; i += 1) {
    const res = await fetch(url);
    assert.equal(res.status, 200);
    etag = res.headers.get('etag');
    bodies.push(Buffer.from(await res.arrayBuffer()));
  }
  assert.ok(bodies[0].equals(bodies[1]) && bodies[1].equals(bodies[2]));
  assert.equal(reads, 1);
  assert.ok(etag);
  const conditional = await new Promise((resolve, reject) => {
    http.get(url, { headers: { 'If-None-Match': etag } }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    }).on('error', reject);
  });
  assert.equal(conditional, 304);
  assert.equal(hashes, 1);
});

test('プレビューは画像でないファイルを従来どおり415で弾き、失敗をキャッシュしない', async (t) => {
  let reads = 0;
  const { db, owner, server } = await setup({ read: async () => { reads += 1; return { buffer: Buffer.from('text'), contentType: 'text/plain' }; } });
  t.after(() => server.close());
  const key = `attachments/${owner.id}/b.txt`;
  await db.createPost({
    userId: owner.id, content: 'public',
    attachments: [{ id: 'b', key, type: 'file', name: 'b.txt' }],
  });
  const url = `http://127.0.0.1:${server.address().port}/uploads/preview?file_id=${encodeURIComponent(key)}`;
  for (let i = 0; i < 2; i += 1) {
    const res = await fetch(url);
    assert.equal(res.status, 415);
    await res.arrayBuffer();
  }
  assert.equal(reads, 2);
});

test('同じ添付キーでもストレージが異なればプレビューを共有しない', async (t) => {
  const red = await pngBuffer();
  const blue = await sharp({ create: { width: 64, height: 64, channels: 3, background: 'blue' } }).png().toBuffer();
  const key = 'attachments/1/shared.png';
  const urls = [];
  for (const buffer of [red, blue]) {
    const { db, owner, server } = await setup({ read: async () => ({ buffer, contentType: 'image/png' }) });
    t.after(() => server.close());
    await db.createPost({ userId: owner.id, content: 'public', attachments: [{ key }] });
    urls.push(`http://127.0.0.1:${server.address().port}/uploads/preview?file_id=${encodeURIComponent(key)}`);
  }
  const bodies = [];
  for (const url of urls) {
    const res = await fetch(url);
    assert.equal(res.status, 200);
    bodies.push(Buffer.from(await res.arrayBuffer()));
  }
  assert.notDeepEqual(bodies[0], bodies[1]);
});
