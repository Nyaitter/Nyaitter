'use strict';

const BaseAuthProvider = require('./BaseAuthProvider');
const EmailService = require('../EmailService');

class EmailAuthProvider extends BaseAuthProvider {
  constructor() {
    super();
    this.emailService = new EmailService();
  }

  get name() {
    return 'email';
  }

  get displayName() {
    return 'メールアドレス';
  }

  isEnabled(config) {
    return Boolean(config?.auth?.methods?.email?.enabled);
  }

  getPublicConfig(config, req = null) {
    const emailConfig = config?.auth?.methods?.email || {};
    return {
      name: this.name,
      displayName: this.displayName,
      enabled: this.isEnabled(config, req),
      allowSignup: this.isSignupAllowed(config, req),
      codeLength: emailConfig.codeLength || 6,
      turnstileRequired: Boolean(config?.turnstile?.enabled),
    };
  }

  async initiate(req, payload = {}, context = {}) {
    const { email } = payload;
    const { config } = context;

    if (!email || typeof email !== 'string') {
      const err = new Error('メールアドレスを入力してください。');
      err.status = 400;
      throw err;
    }

    if (!this.emailService.isValidEmail(email)) {
      const err = new Error('メールアドレスの形式が正しくありません。');
      err.status = 400;
      throw err;
    }

    const emailConfig = config?.auth?.methods?.email || {};
    const expiryMinutes = emailConfig.codeExpiryMinutes || 10;
    const codeLength = emailConfig.codeLength || 6;

    this.emailService.config = config;
    const { code, sessionToken, expiresAt, expiresIn } = this.emailService.generateCode(email, {
      expiryMinutes,
      codeLength,
    });

    await this.emailService.sendVerificationEmail(email, code, {
      siteName: config?.siteName || 'Nyaitter',
    });

    return {
      success: true,
      email: this.emailService.normalizeEmail(email),
      session_token: sessionToken,
      expiresAt,
      expiresIn,
      message: '認証コードをメールに送信しました。',
    };
  }

  async verify(req, payload = {}, context = {}) {
    const { email, code, turnstile_token } = payload;
    const { config, verifyTurnstile } = context;
    if (!email || !code) {
      const err = new Error('メールアドレスと認証コードを入力してください。');
      err.status = 400;
      throw err;
    }

    if (config?.turnstile?.enabled && typeof verifyTurnstile === 'function') {
      const turnstileResult = await verifyTurnstile(turnstile_token);
      if (turnstileResult.success !== true) {
        const err = new Error('Turnstileチャレンジを完了してください。');
        err.status = 403;
        err.code = 'turnstile_required';
        throw err;
      }
    }

    const normalizedEmail = this.emailService.normalizeEmail(email);
    const result = this.emailService.verifyCode(normalizedEmail, code, { consume: false, sessionToken: payload.session_token });
    if (!result.success) {
      const err = new Error(result.reason || '認証コードの検証に失敗しました。');
      err.status = 400;
      throw err;
    }

    const providedName = payload.name ? String(payload.name).trim() : null;

    return {
      success: true,
      identity: {
        authProvider: 'email',
        externalId: normalizedEmail,
        name: providedName,
      },
      profile: {
        email: normalizedEmail,
      },
    };
  }

  consumeVerification(authResult) {
    if (authResult?.identity?.externalId) {
      this.emailService.consumeCode(authResult.identity.externalId);
    }
  }

  // メールアドレスはハイフンを落とさない。別アドレスと一致させてはならない。
  normalizeDestination(value) {
    return this.emailService.normalizeEmail(value);
  }

  async resolveUser(db, authResult, context = {}) {
    const user = await super.resolveUser(db, authResult, context);
    if (authResult?.identity?.externalId) {
      this.emailService.consumeCode(authResult.identity.externalId);
    }
    return user;
  }
}

module.exports = EmailAuthProvider;
