'use strict';

const crypto = require('crypto');
const { readResponseJson } = require('../../utils/boundedResponse');

const GRAPH_API_BASE = 'https://graph.facebook.com/v21.0';

class WhatsAppCodeService {
  constructor({ config = {}, maxPendingCodes = 1000 } = {}) {
    this.config = config;
    this.maxPendingCodes = Math.max(1, Number(maxPendingCodes) || 1000);
    this.pendingCodes = new Map(); // normalizedPhone -> { codeHash, sessionTokenHash, expiresAt, attempts, lastSentAt, exhausted }
    this.cleanupInterval = setInterval(() => this.cleanupExpired(), 60000);
    if (this.cleanupInterval.unref) this.cleanupInterval.unref();
  }

  normalizePhone(phone) {
    return String(phone || '').replace(/[\s\-()]/g, '').trim();
  }

  isValidPhone(phone) {
    return /^\+[1-9]\d{7,14}$/.test(this.normalizePhone(phone));
  }

  hashCode(code, phone) {
    return crypto
      .createHash('sha256')
      .update(`${this.normalizePhone(phone)}:${String(code).trim()}`)
      .digest('hex');
  }

  cleanupExpired() {
    const now = Date.now();
    for (const [phone, record] of this.pendingCodes.entries()) {
      if (record.expiresAt <= now) {
        this.pendingCodes.delete(phone);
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

  generateCode(phone, { expiryMinutes = 10, codeLength = 6 } = {}) {
    const normalized = this.normalizePhone(phone);
    const now = Date.now();

    const existing = this.pendingCodes.get(normalized);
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
    this.makeRoomForPendingCode(normalized);
    this.pendingCodes.set(normalized, {
      codeHash: this.hashCode(code, normalized),
      sessionTokenHash: crypto.createHash('sha256').update(sessionToken).digest('hex'),
      expiresAt,
      attempts: 0,
      lastSentAt: now,
    });

    return { code, sessionToken, expiresAt, expiresIn: expiryMinutes * 60 };
  }

  verifyCode(phone, inputCode, { consume = true, sessionToken = '' } = {}) {
    const normalized = this.normalizePhone(phone);
    const record = this.pendingCodes.get(normalized);

    if (!record) {
      return { success: false, reason: '認証コードが発行されていないか、有効期限が切れています。最初からやり直してください。' };
    }

    if (Date.now() > record.expiresAt) {
      this.pendingCodes.delete(normalized);
      return { success: false, reason: '認証コードの有効期限が切れました。再発行してください。' };
    }

    // 試行回数を使い切った記録は、有効期限まで残す。再発行の60秒待ちが
    // 記録の削除で無効になるのを防ぐ。
    if (record.exhausted) {
      return { success: false, reason: '認証コードの試行回数を超過しました。再度発行してください。' };
    }

    const sessionHash = Buffer.from(crypto.createHash('sha256').update(String(sessionToken || '')).digest('hex'));
    const expectedHash = Buffer.from(String(record.sessionTokenHash || ''));
    if (!sessionToken || sessionHash.length !== expectedHash.length || !crypto.timingSafeEqual(sessionHash, expectedHash)) {
      return { success: false, reason: '認証セッションが無効です。最初からやり直してください。' };
    }

    record.attempts += 1;
    if (record.attempts > 5) {
      record.exhausted = true;
      return { success: false, reason: '認証コードの試行回数を超過しました。再度発行してください。' };
    }

    const inputHash = this.hashCode(inputCode, normalized);
    if (!crypto.timingSafeEqual(Buffer.from(record.codeHash), Buffer.from(inputHash))) {
      return { success: false, reason: '認証コードが一致しません。正しく入力してください。' };
    }

    if (consume) {
      this.pendingCodes.delete(normalized);
    }
    return { success: true };
  }

  consumeCode(phone) {
    this.pendingCodes.delete(this.normalizePhone(phone));
  }

  async sendVerificationCode(phone, code) {
    const method = this.config?.auth?.methods?.whatsapp || {};
    const normalized = this.normalizePhone(phone);
    const response = await fetch(`${GRAPH_API_BASE}/${encodeURIComponent(String(method.phoneNumberId))}/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${String(method.accessToken || '')}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: normalized.replace(/^\+/, ''),
        type: 'template',
        template: {
          name: String(method.templateName || ''),
          language: { code: String(method.templateLanguage || 'ja') },
          components: [
            {
              type: 'body',
              parameters: [{ type: 'text', text: String(code) }],
            },
            {
              type: 'button',
              sub_type: 'url',
              index: '0',
              parameters: [{ type: 'text', text: String(code) }],
            },
          ],
        },
      }),
      signal: AbortSignal.timeout(10000),
    });

    if (!response.ok) {
      const data = await readResponseJson(response, 64 * 1024).catch(() => ({}));
      console.error('[auth:whatsapp] 送信エラー:', data?.error?.message || response.status);
      throw new Error('認証コードの送信に失敗しました。しばらく待ってから再度お試しください。');
    }
    return true;
  }
}

module.exports = WhatsAppCodeService;
