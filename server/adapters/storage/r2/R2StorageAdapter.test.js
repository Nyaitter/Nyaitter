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

test('容量・最新5000件・後続ページは一度の全件走査を共有する', async () => {
  const items = Array.from({ length: 6203 }, (_, i) => ({
    Key: 'attachments/7/' + i + '.bin', Size: i % 5 + 1, LastModified: new Date(1700000000000 + i * 1000),
  }));
  const pages = Array.from({ length: 7 }, (_, i) => items.slice(i * 1000, (i + 1) * 1000));
  const { adapter, requests } = pagedListing(pages);
  Object.assign(adapter, { inventoryCacheTtlMs: 60000, inventoryCacheMaxEntries: 8,
    inventoryCache: new Map(), pendingScans: new Map() });
  const [inventory, usage, page] = await Promise.all([
    adapter.getInventory('attachments/7'), adapter.getUsage('attachments/7'),
    adapter.listFiles('attachments/7', { offset: 4500, limit: 20 }),
  ]);
  const expected = items.slice().reverse();
  assert.equal(inventory.usedBytes, 18606);
  assert.equal(usage, inventory.usedBytes);
  assert.deepEqual(inventory.files.map(file => file.id), expected.slice(0, 5000).map(item => item.Key));
  assert.deepEqual(page, inventory.files.slice(4500, 4520));
  assert.deepEqual(await adapter.getInventory('attachments/7'), inventory);
  assert.deepEqual(requests, [0, 1, 2, 3, 4, 5, 6]);
});

test('書き換え後は進行中の古い結果も親フォルダのキャッシュに戻さない', async () => {
  const adapter = new R2StorageAdapter({ bucket: 'fixture', inventoryCacheTtlMs: 60000 });
  const key = 'attachments/7/nested/copy.bin';
  let bytes = 3;
  let calls = 0;
  const wait = Promise.withResolvers();
  const started = Promise.withResolvers();
  adapter._send = async command => {
    if (command.constructor.name === 'ListObjectsV2Command') {
      assert.equal(command.input.Prefix, 'attachments/7/');
      calls++;
      const snapshot = bytes;
      if (calls === 1) { started.resolve(); await wait.promise; }
      return { Contents: snapshot == null ? [] : [{Key: key, Size: snapshot}] };
    }
    if (command.constructor.name === 'GetObjectCommand') return { Body: Buffer.alloc(13) };
    if (command.constructor.name === 'PutObjectCommand') bytes = command.input.Body.length;
    else if (command.constructor.name === 'DeleteObjectCommand') bytes = null;
    else assert.fail('Unexpected storage operation');
    return {};
  };
  const before = adapter.getInventory('attachments/7');
  await started.promise;
  await adapter.uploadToId({ key, file: Buffer.alloc(9) });
  assert.equal((await adapter.getInventory('attachments/7')).usedBytes, 9);
  wait.resolve();
  assert.equal((await before).usedBytes, 3);
  assert.equal(await adapter.getUsage('attachments/7'), 9);
  assert.equal(calls, 2);
  await adapter.copy('attachments/7/source.bin', key);
  assert.equal(await adapter.getUsage('attachments/7'), 13);
  await adapter.deleteMany([key]);
  assert.deepEqual(await adapter.getInventory('attachments/7'), { usedBytes: 0, files: [] });
  assert.equal(calls, 4);
});

test('失敗した全件走査をキャッシュしない', async () => {
  const { adapter, requests } = pagedListing([[{ Key: 'attachments/7/a.bin', Size: 1 }], [{ Key: 'attachments/7/b.bin', Size: 2 }]]);
  Object.assign(adapter, { inventoryCacheTtlMs: 60000, inventoryCacheMaxEntries: 2,
    inventoryCache: new Map(), pendingScans: new Map() });
  const send = adapter._send;
  adapter._send = async command => {
    if (command.input.ContinuationToken) throw new Error('listing failed');
    return send(command);
  };
  await assert.rejects(adapter.getInventory('attachments/7'), /listing failed/);
  adapter._send = send;
  assert.equal((await adapter.getInventory('attachments/7')).usedBytes, 3);
  assert.deepEqual(requests, [0, 0, 1]);
});

test('主ストレージの古いファイルは、バックアップの先頭から古い複製を押し出しても優先される', async () => {
  const CompositeStorageAdapter = require('../composite/CompositeStorageAdapter');
  const make = (id, day) => ({ id: 'attachments/7/' + id, updatedAt: new Date(Date.UTC(2020,0,1) + day*86400000).toISOString() });
  const primary = Array.from({ length: 1300 }, (_, i) => make('p-' + i, 1400 - i));
  const fallback = [...primary.slice(500).map((x,i) => ({ ...x, updatedAt: new Date(Date.UTC(2099,0,1) + i).toISOString() })),
    ...Array.from({ length: 1500 }, (_, i) => make('f-' + i, 2000-i))];
  const adapter = rows => ({ listFiles: async (_folder, {limit, offset}) => rows.slice(offset,offset+limit) });
  const composite = new CompositeStorageAdapter({
    primary: { ...adapter(primary), getUsage: async () => 7000 },
    fallback: { ...adapter(fallback), getUsage: () => assert.fail('quota uses only primary') },
  });
  const primaryIds = new Set(primary.map(x => x.id));
  const sorted = fallback.filter(x => !primaryIds.has(x.id)).concat(primary).sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt));
  const result = await composite.getInventory('attachments/7', {limit:5});
  assert.equal(result.usedBytes, 7000);
  assert.deepEqual(result.files, sorted.slice(0,5));
  assert.deepEqual(await composite.listFiles('attachments/7', {offset:1800,limit:10}),sorted.slice(1800,1810));
});

test('同時刻の重複はページの大きさで位置を変えない', async () => {
  const CompositeStorageAdapter = require('../composite/CompositeStorageAdapter');
  const adapter = ids => ({
    getUsage: async () => ids.length,
    listFiles: async (_folder, {limit,offset}) => ids.slice(offset,offset+limit).map(id => ({id,updatedAt:'2020-01-01'})),
  });
  const storage = new CompositeStorageAdapter({primary:adapter(['a','b']),fallback:adapter(['b','c'])});
  const all = await storage.listFiles('fixture',{limit:3});
  assert.deepEqual(all.map(x=>x.id),['c','a','b']);
  for (let offset=0;offset<all.length;offset++) {
    assert.deepEqual(await storage.listFiles('fixture',{limit:1,offset}),all.slice(offset,offset+1));
  }
});

test('完全一致検索は全ページの一致ファイルだけを保持し、複合ストレージの主側を優先する', async () => {
  const CompositeStorageAdapter = require('../composite/CompositeStorageAdapter');
  const { createStorageFileName } = require('../safeStoragePath');
  const folder = 'attachments/7';
  const key = (n, name) => `${folder}/${createStorageFileName(n.toString(16).padStart(32, '0'), name, 'text/plain')}`;
  const objects = [
    { Key: key(1, 'exact.json'), Size: 1, LastModified: new Date(1000) },
    { Key: key(2, 'exact.json.more'), Size: 2, LastModified: new Date(3000) },
    { Key: key(3, 'exact.json'), Size: 3, LastModified: new Date(2000) },
  ];
  const adapter = new R2StorageAdapter({ bucket: 'fixture', inventoryCacheTtlMs: 0 });
  let calls = 0;
  adapter._send = async command => {
    calls++;
    assert.equal(command.input.Prefix, folder + '/');
    return command.input.ContinuationToken
      ? { Contents: objects.slice(2) }
      : { Contents: objects.slice(0, 2), IsTruncated: true, NextContinuationToken: 'page2' };
  };
  const matches = await adapter.findFilesByName(folder, 'exact.json');
  assert.equal(calls, 2);
  assert.deepEqual(matches.map(file => file.id), [objects[2].Key, objects[0].Key]);
  const fallback = { async findFilesByName() { return [
    { ...matches[0], size: 300, updatedAt: new Date(5000).toISOString() },
    { id: key(4,'exact.json'), name:'exact.json', size:4, updatedAt:new Date(3000).toISOString() },
  ]; } };
  const merged = await new CompositeStorageAdapter({ primary: adapter, fallback }).findFilesByName(folder,'exact.json');
  assert.deepEqual(merged.map(file => file.size), [4, 3, 1]);
});
