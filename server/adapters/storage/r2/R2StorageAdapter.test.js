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
