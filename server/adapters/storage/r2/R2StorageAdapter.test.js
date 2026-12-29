'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const R2StorageAdapter = require('./R2StorageAdapter');

test('R2 の一括削除は並行数を守り、失敗を返しても他のワーカーを止めない', async () => {
  const keys = ['attachments/1/first.txt', 'attachments/1/second.txt', 'attachments/1/third.txt'];
  const pending = keys.map(() => Promise.withResolvers());
  const started = [];
  const adapter = Object.create(R2StorageAdapter.prototype);
  adapter.deleteConcurrency = 2;
  adapter.delete = (key) => {
    started.push(key);
    return pending[keys.indexOf(key)].promise;
  };

  const batch = adapter.deleteMany([keys[0], keys[0], ...keys.slice(1)]);
  assert.deepEqual(started, keys.slice(0, 2));
  const failure = new Error('unavailable');
  pending[0].reject(failure);
  await assert.rejects(batch, (error) => error === failure);
  assert.deepEqual(started, keys.slice(0, 2));

  pending[1].resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(started, keys);
  pending[2].resolve();
});

function pagedListing(pages) {
  const adapter = Object.create(R2StorageAdapter.prototype);
  const requests = [];
  adapter.bucket = 'fixture';
  adapter._send = async (command) => {
    const { Bucket, Prefix, ContinuationToken, MaxKeys } = command.input;
    assert.equal(command.constructor.name, 'ListObjectsV2Command');
    assert.deepEqual([Bucket, Prefix, MaxKeys], ['fixture', 'attachments/7/', 1000]);
    const index = ContinuationToken == null ? 0 : Number(ContinuationToken);
    requests.push(index);
    assert.ok(index < pages.length);
    return { Contents: pages[index], IsTruncated: index < pages.length - 1, NextContinuationToken: String(index + 1) };
  };
  return { adapter, requests };
}

test('R2 容量は次のページ取得前に集計し、空ページ・フォルダマーカーも従来と同じ容量に数える', async () => {
  let reads = 0;
  const first = [{ get Size() { reads++; return '24'; } }, { Key: 'attachments/7/dir/', Size: 8 }];
  const { adapter, requests } = pagedListing([first, undefined, [{ Size: -10 }, { Size: 'invalid' }, { Size: 5 }]]);
  const send = adapter._send;
  adapter._send = (command) => {
    if (command.input.ContinuationToken) assert.equal(reads, 1);
    return send(command);
  };
  assert.equal(await adapter.getUsage('attachments/7'), 37);
  assert.deepEqual(requests, [0, 1, 2]);
});

test('R2 の複数ページ一覧は同時刻の順序・offset・上限を全件安定ソートと一致させる', async () => {
  const items = Array.from({ length: 6247 }, (_, i) => ({
    Key: 'attachments/7/' + (i % 199 === 0 ? 'dir/' : i + '.bin'),
    LastModified: i % 23 === 0 ? null : new Date(Date.UTC(2025, 6, i % 9 + 1)),
    Size: i % 5,
  }));
  const pages = Array.from({ length: Math.ceil(items.length / 1000) }, (_, i) => items.slice(i * 1000, (i + 1) * 1000));
  const expected = items.filter(x => !x.Key.endsWith('/')).map(x => ({
    id: x.Key, name: x.Key.split('/').at(-1), size: x.Size, updatedAt: x.LastModified?.toISOString() || null,
  })).sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  for (const [offset, limit] of [[0, 1000], [0, 1], [9, 20], [100, 900], [2150, 600], [6200, 100], [8000, 50]]) {
    const { adapter, requests } = pagedListing(pages);
    assert.deepEqual(await adapter.listFiles('attachments/7', { limit, offset }), expected.slice(offset, offset + limit));
    assert.deepEqual(requests, [0, 1, 2, 3, 4, 5, 6]);
  }
});

test('R2 は後続ページの失敗を部分的な一覧・容量として返さない', async () => {
  const failure = new Error('fixture page unavailable');
  for (const method of ['getUsage', 'listFiles']) {
    const { adapter } = pagedListing([[{ Key: 'attachments/7/x.bin', Size: 1 }], []]);
    const send = adapter._send;
    adapter._send = (command) => command.input.ContinuationToken ? Promise.reject(failure) : send(command);
    await assert.rejects(adapter[method]('attachments/7'), e => e === failure);
  }
});

test('ストレージ画面の全容量と5000ファイルを1回の走査で取得する', async () => {
  const entries = Array.from({length: 6203}, (_, i) => ({
    Key: `attachments/7/${i}.bin`, Size: 100 + (i % 13), LastModified: new Date(2026, 0, 1 + (i % 27)),
  }));
  const pages = Array.from({length: 7}, (_, i) => entries.slice(i * 1000, (i + 1) * 1000));
  const {adapter, requests} = pagedListing(pages);
  const inventory = await adapter.getInventory('attachments/7');
  assert.equal(inventory.files.length, 5000);
  assert.equal(inventory.usedBytes, entries.reduce((sum, row) => sum + row.Size, 0));
  assert.deepEqual(requests, [0,1,2,3,4,5,6]);
  const baseline = pagedListing(pages);
  const priorUsage = await baseline.adapter.getUsage('attachments/7');
  const priorFiles = [];
  for (let offset = 0; offset < 5000; offset += 1000) {
    priorFiles.push(...await baseline.adapter.listFiles('attachments/7', {limit:1000, offset}));
  }
  assert.equal(baseline.requests.length, 42);
  assert.equal(inventory.usedBytes, priorUsage);
  assert.deepEqual(inventory.files, priorFiles);
});

test('R2 の再表示は既存キャッシュを使い、無効化後は1回走査して更新する', async () => {
  const pages = [[{Key:'attachments/7/a.bin',Size: 2}]];
  const {adapter, requests} = pagedListing(pages);
  adapter.inventoryCacheTtlMs = 30000;
  adapter.inventoryCacheMaxEntries = 20;
  adapter.usageCache = new Map();
  adapter.listFilesCache = new Map();
  assert.equal((await adapter.getInventory('attachments/7')).usedBytes, 2);
  assert.equal((await adapter.getInventory('attachments/7')).usedBytes, 2);
  assert.deepEqual(requests, [0]);
  pages[0].push({Key:'attachments/7/b.bin',Size:3});
  adapter._invalidateInventoryCacheForKey('attachments/7/b.bin');
  const latest = await adapter.getInventory('attachments/7');
  assert.equal(latest.usedBytes, 5);
  assert.equal(latest.files.length, 2);
  assert.deepEqual(requests, [0,0]);
});

test('R2 のファイル名検索は保存キーではなく元の名前を完全一致で探し、最新を返す', async () => {
  const {createStorageFileName} = require('../safeStoragePath');
  const name = 'nyaitter-advanced-themes.json';
  const row = (id,name,date) => ({
    Key: 'attachments/7/' + createStorageFileName(id.repeat(32), name, 'application/json'),
    Size: 2, LastModified: new Date(date),
  });
  const older = row('a',name,'2026-01-01');
  const newer = row('b',name,'2026-01-02');
  const unrelated = row('c',name+'.bak','2026-01-03');
  const {adapter,requests} = pagedListing([[older,unrelated],[newer]]);
  const selected = await adapter.findFilesByName('attachments/7', name);
  assert.equal(selected.length,1);
  assert.equal(selected[0].id,newer.Key);
  assert.equal(selected[0].name,name);
  assert.deepEqual(requests,[0,1]);
});

test('更新と重なった一覧走査が、更新後の容量・一覧キャッシュを書き戻さない', async () => {
  for (const method of ['getInventory', 'getUsage', 'listFiles']) {
    const old = [{Key:'attachments/7/nested/old.bin', Size: 2}];
    const fresh = [{Key:'attachments/7/nested/new.bin', Size: 3}];
    const pages = [old];
    const {adapter, requests} = pagedListing(pages);
    Object.assign(adapter, {inventoryCacheTtlMs:30000, inventoryCacheMaxEntries:20, usageCache:new Map(), listFilesCache:new Map()});
    const send = adapter._send.bind(adapter);
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    adapter._send = async command => {
      const snapshot = await send(command);
      if (requests.length === 1) {
        started.resolve();
        await release.promise;
      }
      return snapshot;
    };
    const read = () => adapter[method]('attachments/7');
    const first = read();
    await started.promise;
    pages[0] = fresh;
    adapter._invalidateInventoryCacheForKey(fresh[0].Key);
    const current = await read();
    release.resolve();
    await first;
    assert.deepEqual(await read(), current, method);
    assert.deepEqual(requests, [0,0]);
    pages[0] = old;
    adapter._invalidateInventoryCacheForKey(fresh[0].Key);
    assert.notDeepEqual(await read(), current, method);
  }
});
