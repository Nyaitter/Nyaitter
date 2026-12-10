'use strict';

// WebSocket アップグレード試行の回数制限の回帰テスト。
// 判定 (60回/分/接続元) が従来どおりであることと、上限超過時の
// 失効エントリ回収が毎回でなく間隔を空けて行われること。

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

test('上限超過時の失効エントリ回収は間隔を空けて行われる', () => {
  mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  try {
    const limiter = createWsUpgradeRateLimiter();
    // 上限いっぱいまで埋める。
    for (let i = 0; i < 10000; i += 1) limiter.check(`10.0.${(i >> 8) & 255}.${i & 255}`);
    assert.equal(limiter.attempts.size, 10000);
    // 全エントリが失効するまで進め、上限を1件超える。
    mock.timers.tick(60 * 1000);
    limiter.check('198.51.100.1');
    // 初回の回収で失効分が落ち、上限まで戻る。
    assert.equal(limiter.attempts.size, 10000);
    // 直後に上限を超えても、次の回収までは失効エントリが残る (毎回走査しない)。
    limiter.check('198.51.100.2');
    limiter.check('198.51.100.3');
    assert.equal(limiter.attempts.size, 10002);
    // 回収間隔を過ぎると再び上限まで戻る。判定自体は影響を受けない。
    mock.timers.tick(1000);
    limiter.check('198.51.100.4');
    assert.equal(limiter.attempts.size, 10000);
    assert.equal(limiter.check('198.51.100.4'), true);
  } finally {
    mock.timers.reset();
  }
});
