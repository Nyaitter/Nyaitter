'use strict';

const crypto = require('crypto');

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 8;
const LOOKUP_MAX_FAILURES = 10;
const LOOKUP_WINDOW_MS = 10 * 60 * 1000;

function generateDeviceLoginCode() {
  const bytes = crypto.randomBytes(CODE_LENGTH);
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i++) {
    code += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  }
  return code;
}

function normalizeDeviceLoginCode(code) {
  return String(code || '').replace(/[\s-]/g, '').toUpperCase();
}

function hashDeviceLoginCode(code) {
  return crypto
    .createHash('sha256')
    .update(normalizeDeviceLoginCode(code))
    .digest('hex');
}

class DeviceLoginLookupLimiter {
  constructor() {
    this.failures = new Map(); // userId -> { count, windowStartedAt }
    this.cleanupInterval = setInterval(() => this.cleanupExpired(), 60000);
    if (this.cleanupInterval.unref) this.cleanupInterval.unref();
  }

  cleanupExpired(now = Date.now()) {
    for (const [userId, entry] of this.failures.entries()) {
      if (!entry || now - entry.windowStartedAt > LOOKUP_WINDOW_MS) {
        this.failures.delete(userId);
      }
    }
  }

  isLocked(userId) {
    const entry = this.failures.get(Number(userId));
    if (!entry) return false;
    if (Date.now() - entry.windowStartedAt > LOOKUP_WINDOW_MS) {
      this.failures.delete(Number(userId));
      return false;
    }
    return entry.count >= LOOKUP_MAX_FAILURES;
  }

  recordFailure(userId) {
    const key = Number(userId);
    const now = Date.now();
    const entry = this.failures.get(key);
    if (!entry || now - entry.windowStartedAt > LOOKUP_WINDOW_MS) {
      this.failures.set(key, { count: 1, windowStartedAt: now });
      return;
    }
    entry.count += 1;
  }

  clear(userId) {
    this.failures.delete(Number(userId));
  }
}

const defaultLookupLimiter = new DeviceLoginLookupLimiter();

module.exports = {
  CODE_LENGTH,
  generateDeviceLoginCode,
  normalizeDeviceLoginCode,
  hashDeviceLoginCode,
  DeviceLoginLookupLimiter,
  deviceLoginLookupLimiter: defaultLookupLimiter,
};
