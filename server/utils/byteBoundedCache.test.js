'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const ByteBoundedCache = require('./byteBoundedCache');

const entry = (size) => ({ buffer: Buffer.alloc(size) });

test('同じキーへの再設定でバイト数を二重に数えない', () => {
  const cache = new ByteBoundedCache({ maxBytes: 100 });
  cache.set('a', entry(60));
  cache.set('a', entry(60));
  cache.set('b', entry(40));
  assert.equal(cache.bytes, 100);
  assert.ok(cache.get('a'));
  assert.ok(cache.get('b'));
});

test('上限を超えたら古い順に落とし、参照した項目は残る', () => {
  const cache = new ByteBoundedCache({ maxBytes: 100 });
  cache.set('a', entry(50));
  cache.set('b', entry(50));
  assert.ok(cache.get('a'));
  cache.set('c', entry(50));
  assert.equal(cache.get('b'), null);
  assert.ok(cache.get('a'));
  assert.ok(cache.get('c'));
  assert.equal(cache.bytes, 100);
});

test('0バイトの項目も件数の上限を超えない', () => {
  const cache = new ByteBoundedCache({ maxBytes: 100, maxEntries: 2 });
  cache.set('a', entry(0));
  cache.set('b', entry(5));
  assert.ok(cache.get('a'));
  cache.set('c', entry(0));
  assert.equal(cache.get('b'), null);
  assert.equal(cache.bytes, 0);
  assert.equal(cache.size, 2);
});
