'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const RealtimeMembershipCache = require('./RealtimeMembershipCache');

test('同じキーへの同時ミスは取得を1回に集約する', async () => {
  const cache = new RealtimeMembershipCache();
  let loads = 0;
  const loader = async () => {
    loads += 1;
    await new Promise((resolve) => setTimeout(resolve, 10));
    return { id: 'space-1' };
  };
  const results = await Promise.all(Array.from({ length: 20 }, () => cache.lookup('space:1', loader)));
  assert.equal(loads, 1);
  for (const result of results) assert.deepEqual(result, { id: 'space-1' });
  // TTL 内は再取得しない。
  assert.deepEqual(await cache.lookup('space:1', loader), { id: 'space-1' });
  assert.equal(loads, 1);
});

test('正の結果と負の結果で TTL が異なる', async () => {
  let now = 1000;
  const cache = new RealtimeMembershipCache({ now: () => now });
  let loads = 0;
  const hit = async () => { loads += 1; return { id: 1 }; };
  const miss = async () => { loads += 1; return null; };
  await cache.lookup('hit', hit);
  await cache.lookup('miss', miss);
  assert.equal(loads, 2);
  now += 3000; // 負の結果の TTL 2秒を過ぎ、正の結果の TTL 10秒以内
  await cache.lookup('hit', hit);
  assert.equal(loads, 2);
  await cache.lookup('miss', miss);
  assert.equal(loads, 3);
  now += 8000; // 正の結果も期限切れ
  await cache.lookup('hit', hit);
  assert.equal(loads, 4);
});

test('取得中の無効化では結果を保存しない', async () => {
  const cache = new RealtimeMembershipCache();
  let loads = 0;
  let release;
  const loader = () => {
    loads += 1;
    return new Promise((resolve) => { release = () => resolve({ id: loads }); });
  };
  const pending = cache.lookup('space:1', loader);
  cache.invalidate('space:1');
  release();
  assert.deepEqual(await pending, { id: 1 });
  // 無効化前に始まった取得は保存されないため、次回は取り直す。
  const next = cache.lookup('space:1', loader);
  release();
  assert.deepEqual(await next, { id: 2 });
  assert.equal(loads, 2);
});

test('プレフィックス無効化は該当キーだけを消す', async () => {
  const cache = new RealtimeMembershipCache();
  let loads = 0;
  const loader = async () => { loads += 1; return { loads }; };
  await cache.lookup('space-member:a:1', loader);
  await cache.lookup('space:a', loader);
  cache.invalidateByPrefix('space-member:a:');
  assert.deepEqual(await cache.lookup('space:a', loader), { loads: 2 });
  assert.deepEqual(await cache.lookup('space-member:a:1', loader), { loads: 3 });
});

test('取得の失敗は保存されず次回に再試行できる', async () => {
  const cache = new RealtimeMembershipCache();
  let loads = 0;
  const loader = async () => {
    loads += 1;
    if (loads === 1) throw new Error('db down');
    return { id: 1 };
  };
  await assert.rejects(cache.lookup('k', loader), /db down/);
  assert.deepEqual(await cache.lookup('k', loader), { id: 1 });
  assert.equal(loads, 2);
});
