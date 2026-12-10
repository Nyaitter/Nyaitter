'use strict';

const crypto = require('crypto');

class AttenCodeService {
  constructor({ config = {} } = {}) {
    this.config = config;
    this.pendingCodes = new Map(); // normalizedAttenId -> { codeHash, expiresAt, attempts, lastSentAt, issuedIpHash }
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

  generateCode(attenId, { expiryMinutes = 10, codeLength = 6, ipHash = '' } = {}) {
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
    this.pendingCodes.set(key, {
      codeHash: this.hashCode(code, key),
      expiresAt,
      attempts: 0,
      lastSentAt: now,
      issuedIpHash: String(ipHash || ''),
    });

    return { code, expiresAt, expiresIn: expiryMinutes * 60 };
  }

  verifyCode(attenId, inputCode, { consume = true, ipHash = '' } = {}) {
    const key = this._key(attenId);
    const record = this.pendingCodes.get(key);

    if (!record) {
      return { success: false, reason: '認証コードが発行されていないか、有効期限が切れています。最初からやり直してください。' };
    }

    if (Date.now() > record.expiresAt) {
      this.pendingCodes.delete(key);
      return { success: false, reason: '認証コードの有効期限が切れました。再発行してください。' };
    }

    if (record.issuedIpHash && String(ipHash || '') !== record.issuedIpHash) {
      return { success: false, reason: 'コードを発行したIPアドレスと同じ接続から認証してください。' };
    }

    record.attempts += 1;
    if (record.attempts > 5) {
      this.pendingCodes.delete(key);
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
