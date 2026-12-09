'use strict';

const crypto = require('crypto');
const BaseAuthProvider = require('./BaseAuthProvider');

const AUTH_DATE_MAX_AGE_SECONDS = 60 * 60;
const AUTH_DATE_FUTURE_SKEW_SECONDS = 5 * 60;

class TelegramAuthProvider extends BaseAuthProvider {
  get name() {
    return 'telegram';
  }

  get displayName() {
    return 'Telegram';
  }

  _methodConfig(config) {
    return config?.auth?.methods?.telegram || {};
  }

  isEnabled(config) {
    const method = this._methodConfig(config);
    return Boolean(method.enabled && method.botToken && method.botUsername);
  }

  getPublicConfig(config, req = null) {
    const method = this._methodConfig(config);
    return {
      name: this.name,
      displayName: this.displayName,
      enabled: this.isEnabled(config, req),
      allowSignup: this.isSignupAllowed(config, req),
      type: 'widget',
      botUsername: method.botUsername || '',
      turnstileRequired: Boolean(config?.turnstile?.enabled),
    };
  }

  async initiate(req, payload = {}, context = {}) {
    const method = this._methodConfig(context.config);
    return {
      success: true,
      bot_username: method.botUsername || '',
    };
  }

  _verifySignature(payload, botToken) {
    const hash = String(payload.hash || '').toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(hash)) return false;

    // 署名の対象は Telegram が送るフィールドだけに限る。クライアントが続行用に
    // 付け足す入力（名前など）まで含めると正規の署名まで一致しなくなる。
    const telegramFields = ['id', 'first_name', 'last_name', 'username', 'photo_url', 'auth_date'];
    const fields = telegramFields
      .filter((key) => payload[key] !== undefined && payload[key] !== null && payload[key] !== '')
      .sort();
    const dataCheckString = fields
      .map((key) => `${key}=${String(payload[key])}`)
      .join('\n');

    const secretKey = crypto.createHash('sha256').update(String(botToken)).digest();
    const computed = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
    return crypto.timingSafeEqual(Buffer.from(computed), Buffer.from(hash));
  }

  async verify(req, payload = {}, context = {}) {
    const { config } = context;
    const method = this._methodConfig(config);

    const telegramId = payload.id;
    const authDate = Number(payload.auth_date);
    if (telegramId == null || String(telegramId).trim() === '' || !Number.isFinite(authDate)) {
      const err = new Error('Telegram の認証情報が不足しています。');
      err.status = 400;
      err.code = 'telegram_payload_invalid';
      throw err;
    }

    if (!this._verifySignature(payload, method.botToken)) {
      const err = new Error('Telegram の認証情報を確認できませんでした。もう一度ログインしてください。');
      err.status = 400;
      err.code = 'telegram_signature_invalid';
      throw err;
    }

    const nowSeconds = Math.floor(Date.now() / 1000);
    if (authDate > nowSeconds + AUTH_DATE_FUTURE_SKEW_SECONDS || nowSeconds - authDate > AUTH_DATE_MAX_AGE_SECONDS) {
      const err = new Error('Telegram の認証情報の有効期限が切れています。もう一度ログインしてください。');
      err.status = 400;
      err.code = 'telegram_auth_date_stale';
      throw err;
    }

    const username = typeof payload.username === 'string' && payload.username.trim()
      ? payload.username.trim()
      : null;
    const profile = {
      telegram_id: String(telegramId),
    };
    if (username) profile.username = username;
    if (payload.first_name) profile.first_name = String(payload.first_name);
    if (payload.last_name) profile.last_name = String(payload.last_name);
    if (payload.photo_url) profile.photo_url = String(payload.photo_url);

    return {
      success: true,
      identity: {
        authProvider: 'telegram',
        externalId: String(telegramId),
        // Telegram の表示名は公開ハンドルではないため、username が無い場合は
        // ユーザー名として使わず、名前入力へ落とす。
        name: username,
      },
      profile,
    };
  }
}

module.exports = TelegramAuthProvider;
