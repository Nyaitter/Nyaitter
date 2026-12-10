'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DeviceLoginLookupLimiter } = require('./DeviceLoginService');

const WINDOW_MS = 10 * 60 * 1000;

function createLimiter() {
  const limiter = new DeviceLoginLookupLimiter();
  return limiter;
}

function stopLimiter(limiter) {
  clearInterval(limiter.cleanupInterval);
}

test('期限を過ぎた失敗記録は、同じユーザーの再アクセスなしに定期掃除で消える', () => {
  const limiter = createLimiter();
  try {
    const now = Date.now();
    for (let userId = 1; userId <= 100; userId += 1) limiter.recordFailure(userId);
    assert.equal(limiter.failures.size, 100);

    // 全件の窓が切れた状態にして、どのユーザーも再アクセスしないまま掃除する。
    for (const entry of limiter.failures.values()) entry.windowStartedAt = now - WINDOW_MS - 1;
    limiter.cleanupExpired(now);
    assert.equal(limiter.failures.size, 0);
  } finally {
    stopLimiter(limiter);
  }
});

test('定期掃除は窓の中の失敗記録と境界ちょうどの記録を残す', () => {
  const limiter = createLimiter();
  try {
    const now = Date.now();
    limiter.recordFailure(1);
    limiter.recordFailure(2);
    limiter.failures.get(1).windowStartedAt = now - WINDOW_MS + 1000;
    limiter.failures.get(2).windowStartedAt = now - WINDOW_MS;

    limiter.cleanupExpired(now);
    assert.equal(limiter.failures.size, 2);
    assert.equal(limiter.isLocked(1), false);
  } finally {
    stopLimiter(limiter);
  }
});

test('定期掃除用のタイマーが用意され、ロック判定は従来どおり働く', () => {
  const limiter = createLimiter();
  try {
    assert.ok(limiter.cleanupInterval);
    for (let i = 0; i < 10; i += 1) limiter.recordFailure(7);
    assert.equal(limiter.isLocked(7), true);

    limiter.cleanupExpired();
    assert.equal(limiter.isLocked(7), true);
    assert.equal(limiter.failures.size, 1);

    limiter.clear(7);
    assert.equal(limiter.isLocked(7), false);
    assert.equal(limiter.failures.size, 0);
  } finally {
    stopLimiter(limiter);
  }
});
