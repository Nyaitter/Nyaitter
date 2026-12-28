'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');

process.env.NYAITTER_R2_SYNC_STATE = path.join(os.tmpdir(), `nyaitter-r2-sync-test-${process.pid}.json`);
const { findPending, loadHashCache, saveHashCache } = require('./sync-uploads-to-r2');

const MD5_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const MD5_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

test('サイズと更新時刻が変わらないファイルは保存済みハッシュで比べ、読み直さない', async () => {
  const hashCache = new Map([
    ['posts/a.png', { size: 10, mtimeMs: 1000, md5: MD5_A }],
    ['posts/b.png', { size: 20, mtimeMs: 2000, md5: MD5_B }],
  ]);
  const localFiles = [
    // exists しないパスでもキャッシュが使われれば読まれない。
    { filePath: '/nonexistent/posts/a.png', key: 'posts/a.png', size: 10, mtimeMs: 1000 },
    { filePath: '/nonexistent/posts/b.png', key: 'posts/b.png', size: 20, mtimeMs: 2000 },
  ];
  const remoteObjects = new Map([
    ['posts/a.png', { size: 10, etag: MD5_A }],
    ['posts/b.png', { size: 20, etag: MD5_B }],
  ]);
  const pending = await findPending(localFiles, remoteObjects, hashCache);
  assert.deepEqual(pending, []);
});

test('更新時刻が変わったファイルはハッシュを計算し直して差分を検出する', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nyaitter-r2-sync-'));
  const filePath = path.join(tmpDir, 'a.png');
  await fs.writeFile(filePath, 'changed-content');
  const stat = await fs.stat(filePath);
  const hashCache = new Map([['posts/a.png', { size: stat.size, mtimeMs: stat.mtimeMs - 1, md5: MD5_A }]]);
  const remoteObjects = new Map([['posts/a.png', { size: stat.size, etag: MD5_A }]]);
  const pending = await findPending([{ filePath, key: 'posts/a.png', size: stat.size, mtimeMs: stat.mtimeMs }], remoteObjects, hashCache);
  assert.equal(pending.length, 1);
  const entry = hashCache.get('posts/a.png');
  assert.equal(entry.mtimeMs, stat.mtimeMs);
  assert.match(entry.md5, /^[0-9a-f]{32}$/);
  assert.notEqual(entry.md5, MD5_A);
  await fs.rm(tmpDir, { recursive: true, force: true });
});

test('サイズが違うファイルはハッシュを計算せずアップロード対象にする', async () => {
  const hashCache = new Map();
  const pending = await findPending(
    [{ filePath: '/nonexistent/x.png', key: 'x.png', size: 5, mtimeMs: 1 }],
    new Map([['x.png', { size: 6, etag: MD5_A }]]),
    hashCache,
  );
  assert.equal(pending.length, 1);
  assert.equal(hashCache.size, 0);
});

test('ハッシュキャッシュを保存して読み戻せる', async () => {
  const cache = new Map([['posts/a.png', { size: 10, mtimeMs: 1000, md5: MD5_A }]]);
  await saveHashCache(cache);
  const loaded = await loadHashCache();
  assert.deepEqual(loaded.get('posts/a.png'), { size: 10, mtimeMs: 1000, md5: MD5_A });
  await fs.rm(process.env.NYAITTER_R2_SYNC_STATE, { force: true });
  const missing = await loadHashCache();
  assert.equal(missing.size, 0);
});
