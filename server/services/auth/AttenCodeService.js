'use strict';

const crypto = require('crypto');

class AttenCodeService {
  constructor({ config = {}, maxPendingCodes = 1000 } = {}) {
    this.config = config;
    this.maxPendingCodes = Math.max(1, Number(maxPendingCodes) || 1000);
    this.pendingCodes = new Map(); // normalizedAttenId -> { codeHash, sessionTokenHash, expiresAt, attempts, lastSentAt, exhausted }
    this.cleanupInterval = setInterval(() => this.cleanupExpired(), 60000);
    if (this.cleanupInterval.unref) this.cleanupInterval.unref();
  }

  normalizeAttenId(attenId) {
    return String(attenId || '').trim().replace(/^@+/, '');
  }

  isValidAttenId(attenId) {
    return /^[A-Za-z0-9_-]{1,50}$/.test(this.normalizeAttenId(attenId));
  }

  _key(attenId) {
    return this.normalizeAttenId(attenId).toLowerCase();
  }

  hashCode(code, attenId) {
    return crypto
      .createHash('sha256')
      .update(`${this._key(attenId)}:${String(code).trim()}`)
      .digest('hex');
  }

  cleanupExpired() {
    const now = Date.now();
    for (const [key, record] of this.pendingCodes.entries()) {
      if (record.expiresAt <= now) {
        this.pendingCodes.delete(key);
      }
    }
  }

  makeRoomForPendingCode(key) {
    this.cleanupExpired();
    if (this.pendingCodes.delete(key)) return;
    while (this.pendingCodes.size >= this.maxPendingCodes) {
      const oldestKey = this.pendingCodes.keys().next().value;
      if (oldestKey === undefined) break;
      this.pendingCodes.delete(oldestKey);
    }
  }

  generateCode(attenId, { expiryMinutes = 10, codeLength = 6 } = {}) {
    const key = this._key(attenId);
    const now = Date.now();

    const existing = this.pendingCodes.get(key);
    if (existing && existing.lastSentAt && now - existing.lastSentAt < 60000) {
      const remainingSeconds = Math.ceil((60000 - (now - existing.lastSentAt)) / 1000);
      const err = new Error(`認証コードを再送信するには、あと${remainingSeconds}秒お待ちください。`);
      err.status = 429;
      err.code = 'rate_limit_exceeded';
      throw err;
    }

    let code = '';
    const digits = '0123456789';
    const randomBytes = crypto.randomBytes(codeLength);
    for (let i = 0; i < codeLength; i++) {
      code += digits[randomBytes[i] % digits.length];
    }

    const expiresAt = now + expiryMinutes * 60 * 1000;
    const sessionToken = crypto.randomBytes(32).toString('base64url');
    this.makeRoomForPendingCode(key);
    this.pendingCodes.set(key, {
      codeHash: this.hashCode(code, key),
      sessionTokenHash: this.hashSessionToken(sessionToken),
      expiresAt,
      attempts: 0,
      lastSentAt: now,
    });

    return { code, sessionToken, expiresAt, expiresIn: expiryMinutes * 60 };
  }

  hashSessionToken(sessionToken) {
    return crypto.createHash('sha256').update(String(sessionToken || '')).digest('hex');
  }

  verifyCode(attenId, inputCode, { consume = true, sessionToken = '' } = {}) {
    const key = this._key(attenId);
    const record = this.pendingCodes.get(key);

    if (!record) {
      return { success: false, reason: '認証コードが発行されていないか、有効期限が切れています。最初からやり直してください。' };
    }

    if (Date.now() > record.expiresAt) {
      this.pendingCodes.delete(key);
      return { success: false, reason: '認証コードの有効期限が切れました。再発行してください。' };
    }

    // 試行回数を使い切った記録は、有効期限まで残す。再発行の60秒待ちが
    // 記録の削除で無効になるのを防ぐ。
    if (record.exhausted) {
      return { success: false, reason: '認証コードの試行回数を超過しました。再度発行してください。' };
    }

    const sessionHash = Buffer.from(this.hashSessionToken(sessionToken));
    const expectedHash = Buffer.from(String(record.sessionTokenHash || ''));
    if (!sessionToken || sessionHash.length !== expectedHash.length || !crypto.timingSafeEqual(sessionHash, expectedHash)) {
      return { success: false, reason: '認証セッションが無効です。最初からやり直してください。' };
    }

    record.attempts += 1;
    if (record.attempts > 5) {
      record.exhausted = true;
      return { success: false, reason: '認証コードの試行回数を超過しました。再度発行してください。' };
    }

    const inputHash = this.hashCode(inputCode, key);
    if (!crypto.timingSafeEqual(Buffer.from(record.codeHash), Buffer.from(inputHash))) {
      return { success: false, reason: '認証コードが一致しません。正しく入力してください。' };
    }

    if (consume) {
      this.pendingCodes.delete(key);
    }
    return { success: true };
  }

  consumeCode(attenId) {
    this.pendingCodes.delete(this._key(attenId));
  }
}

module.exports = AttenCodeService;
