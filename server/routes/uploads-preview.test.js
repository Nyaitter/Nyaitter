'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const sharp = require('sharp');
const uploadsRouter = require('./uploads');

async function setup(storage) {
  uploadsRouter.clearPreviewCache();
  const app = express();
  app.use(express.json());
  app.locals.storageAdapter = storage;
  app.locals.dbAdapter = {};
  app.use('/uploads', uploadsRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return server;
}

async function pngBuffer() {
  return sharp({ create: { width: 64, height: 64, channels: 3, background: { r: 200, g: 40, b: 40 } } }).png().toBuffer();
}

test('プレビューは同じファイルの再取得でストレージと変換を繰り返さない', async (t) => {
  const png = await pngBuffer();
  let reads = 0;
  const server = await setup({ read: async () => { reads += 1; return { buffer: png, contentType: 'image/png' }; } });
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/uploads/preview?file_id=${encodeURIComponent('attachments/1/a.png')}`;
  const bodies = [];
  for (let i = 0; i < 3; i += 1) {
    const res = await fetch(url);
    assert.equal(res.status, 200);
    bodies.push(Buffer.from(await res.arrayBuffer()));
  }
  assert.ok(bodies[0].equals(bodies[1]) && bodies[1].equals(bodies[2]));
  assert.equal(reads, 1);
});

test('プレビューは画像でないファイルを従来どおり415で弾き、失敗をキャッシュしない', async (t) => {
  let reads = 0;
  const server = await setup({ read: async () => { reads += 1; return { buffer: Buffer.from('text'), contentType: 'text/plain' }; } });
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/uploads/preview?file_id=${encodeURIComponent('attachments/1/b.txt')}`;
  for (let i = 0; i < 2; i += 1) {
    const res = await fetch(url);
    assert.equal(res.status, 415);
    await res.arrayBuffer();
  }
  assert.equal(reads, 2);
});
