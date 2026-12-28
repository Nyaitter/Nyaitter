'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const MemoryBoundedCache = require('./MemoryBoundedCache');

test('ヒープ計測は1秒に1回へ抑え、超過時は期限切れ優先で穏やかに減らす', async () => {
  const originalMemoryUsage = process.memoryUsage;
  let calls = 0;
  let heapUsed = 10 * 1024 * 1024;
  process.memoryUsage = () => {
    calls += 1;
    return { heapUsed };
  };
  try {
    const cache = new MemoryBoundedCache({ maxSize: 100, ttlMs: 60000, maxHeapMb: 100 });
    for (let i = 0; i < 50; i += 1) cache.set(`k${i}`, { i });
    assert.equal(calls, 1, '連続した set でも計測は1回');
    assert.equal(cache.size, 50, '上限未満では削らない');

    // 一部を期限切れにし、1秒後に上限超過の計測へ切り替える。
    cache.cache.get('k0').expiresAt = 0;
    cache.cache.get('k1').expiresAt = 0;
    await new Promise((resolve) => setTimeout(resolve, 1050));
    heapUsed = 200 * 1024 * 1024;
    cache.set('k50', { i: 50 });

    assert.equal(calls, 2);
    assert.equal(cache.cache.has('k0'), false, '期限切れを先に落とす');
    assert.equal(cache.cache.has('k1'), false);
    // 期限切れ2件を除いた48件から1割（4件）を減らし、追加した1件を加えた数になる。
    assert.equal(cache.size, 45);
    assert.ok(cache.cache.has('k50'), '追加した項目は残る');
  } finally {
    process.memoryUsage = originalMemoryUsage;
  }
});
