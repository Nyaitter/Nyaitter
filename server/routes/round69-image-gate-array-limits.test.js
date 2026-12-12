'use strict';

// 第69ラウンドC: 画像生成の待ち行列上限、アイコン縮小の画素上限、
// 一括ID・タグ配列の上限判定を全件走査の前に行うこと。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const sharp = require('sharp');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const uploadsRouter = require('./uploads');
const usersRouter = require('./users');
const hub = require('../services/HubService');
const { normalizeConnectTags } = require('../services/ConnectService');

async function startApp(t, mounts, locals = {}) {
  const app = express();
  app.use(express.json());
  Object.assign(app.locals, locals);
  for (const [path, router] of mounts) app.use(path, router);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
}

// 配列の要素アクセス回数を数える。早期に打ち切れば全件に触らない。
function countingArray(values) {
  let accesses = 0;
  const proxy = new Proxy(values, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && /^\d+$/.test(prop)) accesses += 1;
      return Reflect.get(target, prop, receiver);
    },
  });
  return { proxy, accesses: () => accesses };
}

test('プレビュー生成の待ち行列は上限を超えたら503で返す', async (t) => {
  uploadsRouter.clearPreviewCache();
  let releaseReads;
  const gate = new Promise((resolve) => { releaseReads = resolve; });
  const storage = {
    async read() {
      await gate;
      const error = new Error('not found');
      error.code = 'ENOENT';
      throw error;
    },
  };
  const db = new InMemoryAdapter();
  const owner = await db.createUser({ name: 'owner' });
  const session = await new SessionManager({ dbAdapter: db }).createSession(owner.id, {});
  const headers = { authorization: `Bearer ${session.token}` };
  const base = await startApp(t, [['/uploads', uploadsRouter]], { storageAdapter: storage, dbAdapter: db });
  const settled = [];
  const requests = Array.from({ length: 90 }, (_, i) => (
    fetch(`${base}/uploads/preview?file_id=${encodeURIComponent(`attachments/${owner.id}/q${i}.png`)}`, { headers })
      .then(async (res) => { settled.push(res.status); await res.arrayBuffer(); return res.status; })
  ));
  const deadline = Date.now() + 10000;
  while (settled.filter((status) => status === 503).length < 10 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const settledBeforeRelease = [...settled];
  releaseReads();
  const statuses = await Promise.all(requests);
  assert.ok(
    settledBeforeRelease.filter((status) => status === 503).length >= 10,
    `解放前に503で返った件数 ${settledBeforeRelease.length} 件`,
  );
  assert.ok(statuses.every((status) => status === 404 || status === 503));
});

test('Connectのタグ正規化は上限超過を全件走査せずに弾く', () => {
  const values = Array.from({ length: 100000 }, (_, i) => `t${i}`);
  const counted = countingArray(values);
  const result = normalizeConnectTags(counted.proxy, { maxTags: 10, tagLength: 30 });
  assert.equal(result, undefined);
  assert.ok(counted.accesses() < 1000, `要素アクセス ${counted.accesses()} 回`);
  assert.deepEqual(normalizeConnectTags(['a', 'b', 'a', ''], { maxTags: 10, tagLength: 30 }), ['a', 'b']);
});

test('Pocket追加は上限超過を全件走査せずに弾く', async () => {
  const db = new InMemoryAdapter();
  const values = Array.from({ length: 100000 }, (_, i) => `set${i}`);
  const counted = countingArray(values);
  const result = await hub.addPocketSets(db, 1, counted.proxy);
  assert.equal(result, null);
  assert.ok(counted.accesses() < 5000, `要素アクセス ${counted.accesses()} 回`);
  assert.deepEqual(await hub.addPocketSets(db, 1, ['gohan', 'gohan']), ['gohan']);
});

test('画素上限を超えるアイコンは縮小せず元のまま返す', async (t) => {
  const huge = await sharp({
    create: { width: 8000, height: 8000, channels: 3, background: { r: 10, g: 20, b: 30 } },
  }).png().toBuffer();
  const db = new InMemoryAdapter();
  const user = await db.createUser({ name: 'icon-user' });
  user.icon_data = `attachments/${user.id}/icon.png`;
  const storage = { read: async () => ({ buffer: huge, contentType: 'image/png' }) };
  const base = await startApp(t, [['/users', usersRouter]], { dbAdapter: db, storageAdapter: storage });
  const res = await fetch(`${base}/users/${user.id}/icon`);
  assert.equal(res.status, 200);
  const body = Buffer.from(await res.arrayBuffer());
  assert.ok(body.equals(huge), '縮小されず元のバイト列が返る');
});
