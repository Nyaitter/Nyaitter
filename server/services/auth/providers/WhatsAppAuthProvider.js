'use strict';

const BaseAuthProvider = require('./BaseAuthProvider');
const WhatsAppCodeService = require('../WhatsAppCodeService');

class WhatsAppAuthProvider extends BaseAuthProvider {
  constructor() {
    super();
    this.codeService = new WhatsAppCodeService();
  }

  get name() {
    return 'whatsapp';
  }

  get displayName() {
    return 'WhatsApp';
  }

  _methodConfig(config) {
    return config?.auth?.methods?.whatsapp || {};
  }

  isEnabled(config) {
    const method = this._methodConfig(config);
    return Boolean(method.enabled && method.phoneNumberId && method.accessToken && method.templateName);
  }

  getPublicConfig(config, req = null) {
    return {
      name: this.name,
      displayName: this.displayName,
      enabled: this.isEnabled(config, req),
      allowSignup: this.isSignupAllowed(config, req),
      codeLength: 6,
      turnstileRequired: Boolean(config?.turnstile?.enabled),
    };
  }

  async initiate(req, payload = {}, context = {}) {
    const { phone, turnstile_token } = payload;
    const { config, verifyTurnstile } = context;

    if (!phone || typeof phone !== 'string') {
      const err = new Error('電話番号を入力してください。');
      err.status = 400;
      throw err;
    }

    if (!this.codeService.isValidPhone(phone)) {
      const err = new Error('電話番号は国番号を含む国際形式で入力してください。');
      err.status = 400;
      throw err;
    }

    // コード送信には実費がかかるため、開始時点でボット対策を確認する。
    if (config?.turnstile?.enabled && typeof verifyTurnstile === 'function') {
      const turnstileResult = await verifyTurnstile(turnstile_token);
      if (turnstileResult.success !== true) {
        const err = new Error('Turnstileチャレンジを完了してください。');
        err.status = 403;
        err.code = 'turnstile_required';
        throw err;
      }
    }

    this.codeService.config = config;
    const { code, sessionToken, expiresAt, expiresIn } = this.codeService.generateCode(phone, {
      expiryMinutes: 10,
      codeLength: 6,
    });

    await this.codeService.sendVerificationCode(phone, code);

    return {
      success: true,
      phone: this.codeService.normalizePhone(phone),
      session_token: sessionToken,
      expiresAt,
      expiresIn,
      message: '認証コードを WhatsApp に送信しました。',
    };
  }

  async verify(req, payload = {}, context = {}) {
    const { phone, code } = payload;
    if (!phone || !code) {
      const err = new Error('電話番号と認証コードを入力してください。');
      err.status = 400;
      throw err;
    }

    const normalizedPhone = this.codeService.normalizePhone(phone);
    const result = this.codeService.verifyCode(normalizedPhone, code, { consume: false, sessionToken: payload.session_token });
    if (!result.success) {
      const err = new Error(result.reason || '認証コードの検証に失敗しました。');
      err.status = 400;
      throw err;
    }

    const providedName = payload.name ? String(payload.name).trim() : null;

    return {
      success: true,
      identity: {
        authProvider: 'whatsapp',
        externalId: normalizedPhone,
        name: providedName,
      },
      profile: {
        phone: normalizedPhone,
      },
    };
  }

  consumeVerification(authResult) {
    if (authResult?.identity?.externalId) {
      this.codeService.consumeCode(authResult.identity.externalId);
    }
  }

  // 電話番号は空白・ハイフン・括弧だけを落とす。国番号の表記ゆれは
  // E.164 形式を必須とする発行時の検証で縛られている。
  normalizeDestination(value) {
    return this.codeService.normalizePhone(value);
  }

  async resolveUser(db, authResult, context = {}) {
    const user = await super.resolveUser(db, authResult, context);
    if (authResult?.identity?.externalId) {
      this.codeService.consumeCode(authResult.identity.externalId);
    }
    return user;
  }
}

module.exports = WhatsAppAuthProvider;
