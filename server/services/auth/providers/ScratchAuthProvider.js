'use strict';

const BaseAuthProvider = require('./BaseAuthProvider');
const {
  generateVerificationCode,
  verifyPendingCode,
  consumeVerificationCode,
} = require('../../../utils/scratchVerifier');
const { verifyScratchAccount } = require('../../../utils/scratchAccountVerifier');
const { isWithinRange } = require('../../../utils/settingFormats');
const { getRequestLoginMetadata } = require('../LoginSecurityService');

function isValidScratchUsername(username, lengthConfig) {
  return (
    typeof username === 'string' &&
    /^[a-zA-Z0-9_-]+$/.test(username) &&
    isWithinRange(username.length, lengthConfig)
  );
}

class ScratchAuthProvider extends BaseAuthProvider {
  get name() {
    return 'scratch';
  }

  get displayName() {
    return 'Scratch';
  }

  isEnabled(config) {
    if (config?.auth?.methods?.scratch?.enabled !== undefined) {
      return Boolean(config.auth.methods.scratch.enabled);
    }
    return config?.auth?.scratch?.enabled !== false;
  }

  getPublicConfig(config, req = null) {
    const scratchConfig = config?.auth?.methods?.scratch || {};
    return {
      name: this.name,
      displayName: this.displayName,
      enabled: this.isEnabled(config, req),
      allowSignup: this.isSignupAllowed(config, req),
      verificationProjectId: scratchConfig.verificationProjectId || config?.scratch?.verificationProjectId || '',
      turnstileRequired: Boolean(config?.turnstile?.enabled),
      rejectNewScratcher: Boolean(scratchConfig.rejectNewScratcher),
      rejectStudentAccounts: Boolean(scratchConfig.rejectStudentAccounts),
      minQualifiedFollowers: Number(scratchConfig.minQualifiedFollowers || 0),
    };
  }

  async initiate(req, payload = {}, context = {}) {
    const { config } = context;
    const scratchConfig = config?.auth?.methods?.scratch || {};
    const projectId = scratchConfig.verificationProjectId || config?.scratch?.verificationProjectId || '';

    const { ipHash } = getRequestLoginMetadata(req);
    const { code, expiresAt } = generateVerificationCode(ipHash);

    return {
      code,
      expiresAt,
      projectUrl: projectId ? `https://scratch.mit.edu/projects/${encodeURIComponent(projectId)}/` : '',
    };
  }

  async verify(req, payload = {}, context = {}) {
    const { code, turnstile_token } = payload;
    const { config, verifyTurnstile } = context;
    const ip = req.ip || req.socket?.remoteAddress || '127.0.0.1';
    const { ipHash } = getRequestLoginMetadata(req);

    if (!code || typeof code !== 'string') {
      const err = new Error('認証コードが必要です。');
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

    const codeResult = await verifyPendingCode(code.toUpperCase(), ipHash);
    if (!codeResult.success) {
      const err = new Error(codeResult.reason);
      err.status = 400;
      throw err;
    }

    const username = codeResult.username;
    if (!isValidScratchUsername(username, config?.limits?.scratchUsernameLength)) {
      const err = new Error('Scratchユーザー名の形式が無効です。');
      err.status = 400;
      throw err;
    }

    const accountCheck = await verifyScratchAccount(username, ip);
    if (!accountCheck.ok) {
      const err = new Error(accountCheck.reason || 'Scratchアカウントの検証に失敗しました。');
      err.status = 400;
      throw err;
    }

    const consumption = consumeVerificationCode(code, ipHash);
    if (!consumption.success) {
      const err = new Error(consumption.reason);
      err.status = 400;
      throw err;
    }

    return {
      success: true,
      identity: {
        authProvider: 'scratch',
        scid: username,
        name: username,
      },
      profile: {
        scratchUsername: username,
      },
    };
  }

  async resolveUser(db, authResult, context = {}) {
    return await super.resolveUser(db, authResult, context);
  }
}

module.exports = ScratchAuthProvider;
