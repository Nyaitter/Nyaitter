'use strict';

// WebSocket アップグレード試行の回数制限の回帰テスト。
// 判定と保持件数の上限を確認する。

const assert = require('node:assert/strict');
const { test, mock } = require('node:test');
const { createWsUpgradeRateLimiter } = require('./wsUpgradeRateLimit');

test('60回までは許可され、61回目から拒否され、ウィンドウを過ぎると数え直される', () => {
  mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  try {
    const limiter = createWsUpgradeRateLimiter();
    for (let i = 0; i < 60; i += 1) assert.equal(limiter.check('192.0.2.1'), true);
    assert.equal(limiter.check('192.0.2.1'), false);
    // 接続元が違えば独立に数える。
    assert.equal(limiter.check('192.0.2.2'), true);
    mock.timers.tick(60 * 1000);
    assert.equal(limiter.check('192.0.2.1'), true);
  } finally {
    mock.timers.reset();
  }
});

test('保持件数は上限を超えず古いキーから落とす', () => {
  const limiter = createWsUpgradeRateLimiter();
  for (let i = 0; i < 12000; i += 1) limiter.check(`10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`);
  assert.equal(limiter.attempts.size, 10000);
});

test('資格情報キーと接続元キーは別々に数える', () => {
  const limiter = createWsUpgradeRateLimiter();
  for (let i = 0; i < 60; i += 1) assert.equal(limiter.check('cred:aaa'), true);
  assert.equal(limiter.check('cred:aaa'), false);
  assert.equal(limiter.check('cred:bbb'), true);
  assert.equal(limiter.check('ip:192.0.2.1', 1200), true);
});
