'use strict';

const { rateLimitIpKey } = require('./clientIp');

// WebSocket アップグレード試行の接続元ごとの回数制限。
// 上限を超えたときに失効済みエントリを回収する走査は、毎回行うと
// エントリ数に比例するコストが試行のたびに掛かるため、間隔を空ける。
// 回収が遅れても判定は変わらない: 失効したエントリは次にその接続元が
// 来た時点で数え直され、ウィンドウ内のエントリは回収対象にならない。
const WINDOW_MS = 60 * 1000;
const MAX_ATTEMPTS = 60;
const MAX_TRACKED_KEYS = 10000;
const SWEEP_INTERVAL_MS = 1000;

function createWsUpgradeRateLimiter() {
  const attempts = new Map();
  let lastSweepAt = 0;

  function check(ip) {
    // IPv6 の一時アドレス回転で上限を回避できないよう /64 単位で数える。
    const key = rateLimitIpKey(ip);
    const now = Date.now();
    const entry = attempts.get(key) || { count: 0, resetTime: now + WINDOW_MS };
    if (now >= entry.resetTime) {
      entry.count = 0;
      entry.resetTime = now + WINDOW_MS;
    }
    entry.count += 1;
    attempts.set(key, entry);
    if (attempts.size > MAX_TRACKED_KEYS && now - lastSweepAt >= SWEEP_INTERVAL_MS) {
      lastSweepAt = now;
      for (const [key, value] of attempts) {
        if (attempts.size <= MAX_TRACKED_KEYS) break;
        if (now >= value.resetTime) attempts.delete(key);
      }
    }
    return entry.count <= MAX_ATTEMPTS;
  }

  return { check, attempts };
}

module.exports = { createWsUpgradeRateLimiter };
