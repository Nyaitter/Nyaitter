'use strict';

const { rateLimitIpKey } = require('./clientIp');

// WebSocket アップグレード試行の回数制限。接続元と資格情報の
// どちらでも数えられるよう、キーは呼び出し側が決める。
const WINDOW_MS = 60 * 1000;
const MAX_ATTEMPTS = 60;
const MAX_TRACKED_KEYS = 10000;

function normalizeKey(key) {
  const text = String(key || 'unknown');
  if (text.startsWith('ip:')) return `ip:${rateLimitIpKey(text.slice(3))}`;
  if (text.startsWith('cred:')) return text.slice(0, 128);
  return `ip:${rateLimitIpKey(text)}`;
}

function createWsUpgradeRateLimiter() {
  const attempts = new Map();

  function check(key, maxAttempts = MAX_ATTEMPTS) {
    const normalizedKey = normalizeKey(key);
    const now = Date.now();
    let entry = attempts.get(normalizedKey);
    if (entry && now >= entry.resetTime) {
      entry.count = 0;
      entry.resetTime = now + WINDOW_MS;
    }
    if (!entry) {
      // 保持件数は上限で止め、古いものから落とす。
      while (attempts.size >= MAX_TRACKED_KEYS) {
        attempts.delete(attempts.keys().next().value);
      }
      entry = { count: 0, resetTime: now + WINDOW_MS };
    }
    entry.count += 1;
    attempts.delete(normalizedKey);
    attempts.set(normalizedKey, entry);
    return entry.count <= maxAttempts;
  }

  return { check, attempts };
}

module.exports = { createWsUpgradeRateLimiter, MAX_ATTEMPTS, MAX_TRACKED_KEYS };
