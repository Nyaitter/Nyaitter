'use strict';

const crypto = require('crypto');
const BaseAuthProvider = require('./BaseAuthProvider');
const {
  parseAuthenticatorData,
  parseAttestationObject,
  verifySignature,
  rpIdHashMatches,
  originMatchesRpId,
  decodeCbor,
} = require('../webauthn');

function fail(message, status = 400, code = null) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

class PasskeyAuthProvider extends BaseAuthProvider {
  constructor({ maxPendingChallenges = 1000 } = {}) {
    super();
    this.pendingChallenges = new Map();
    this.maxPendingChallenges = Math.max(1, Number(maxPendingChallenges) || 1000);
  }

  get name() {
    return 'passkey';
  }

  get displayName() {
    return 'パスキー';
  }

  // パスキーは既存アカウントへの連携専用で、新規作成はできない。
  get canCreateAccount() {
    return false;
  }

  isEnabled(config) {
    return Boolean(config?.auth?.methods?.passkey?.enabled);
  }

  getPublicConfig(config, req = null) {
    const passkeyConfig = config?.auth?.methods?.passkey || {};
    const rpId = passkeyConfig.rpId || req?.hostname || 'localhost';
    return {
      name: this.name,
      displayName: this.displayName,
      enabled: this.isEnabled(config, req),
      allowSignup: this.isSignupAllowed(config, req),
      turnstileRequired: Boolean(config?.turnstile?.enabled),
      rpName: passkeyConfig.rpName || 'Nyaitter',
      rpId,
    };
  }

  generateChallenge(rpId, ttlMs = 5 * 60 * 1000) {
    this._sweepExpiredChallenges();
    while (this.pendingChallenges.size >= this.maxPendingChallenges) {
      const oldestKey = this.pendingChallenges.keys().next().value;
      if (oldestKey === undefined) break;
      this.pendingChallenges.delete(oldestKey);
    }
    const challenge = crypto.randomBytes(32).toString('base64url');
    this.pendingChallenges.set(challenge, {
      challenge,
      rpId,
      expiresAt: Date.now() + ttlMs,
    });
    return challenge;
  }

  consumeChallenge(challenge) {
    if (!challenge || typeof challenge !== 'string') return null;
    const entry = this.pendingChallenges.get(challenge);
    if (!entry) return null;
    this.pendingChallenges.delete(challenge);
    if (entry.expiresAt < Date.now()) return null;
    return entry;
  }

  _sweepExpiredChallenges() {
    const now = Date.now();
    for (const [key, val] of this.pendingChallenges.entries()) {
      if (val.expiresAt <= now) this.pendingChallenges.delete(key);
    }
  }

  async initiate(req, payload = {}, context = {}) {
    const { turnstile_token } = payload;
    const { config, verifyTurnstile } = context;

    if (config?.turnstile?.enabled && typeof verifyTurnstile === 'function') {
      const turnstileResult = await verifyTurnstile(turnstile_token);
      if (turnstileResult.success !== true) {
        const err = new Error('Turnstileチャレンジを完了してください。');
        err.status = 400;
        err.code = 'turnstile_required';
        throw err;
      }
    }

    const passkeyConfig = config?.auth?.methods?.passkey || {};
    const rpId = passkeyConfig.rpId || req?.hostname || 'localhost';

    // Challenge generation for WebAuthn authentication
    const challenge = this.generateChallenge(rpId);
    return {
      challenge,
      rpId,
      timeout: 60000,
      userVerification: 'preferred',
    };
  }

  async verify(req, payload = {}, context = {}) {
    const { credentialId, response } = payload;
    if (!credentialId) {
      const err = new Error('パスキーの認証情報 (credentialId) が不足しています。');
      err.status = 400;
      throw err;
    }

    if (!response || typeof response !== 'object') {
      const err = new Error('パスキーの認証レスポンス (response) が不足しています。');
      err.status = 400;
      throw err;
    }

    const clientDataJSONRaw = response.clientDataJSON || payload.clientDataJSON;
    if (!clientDataJSONRaw) {
      const err = new Error('パスキーのクライアントデータ (clientDataJSON) が不足しています。');
      err.status = 400;
      throw err;
    }

    let clientData;
    try {
      const clientDataStr = Buffer.from(clientDataJSONRaw, 'base64url').toString('utf8');
      clientData = JSON.parse(clientDataStr);
    } catch (_) {
      const err = new Error('clientDataJSON の形式が不正です。');
      err.status = 400;
      throw err;
    }

    // 1. Verify Challenge (prevent replay attacks and uninitiated requests)
    const pending = this.consumeChallenge(clientData.challenge);
    if (!pending) {
      const err = new Error('パスキーの認証チャレンジが無効か、有効期限が切れています。もう一度やり直してください。');
      err.status = 400;
      err.code = 'invalid_challenge';
      throw err;
    }

    // 2. Verify type (webauthn.get for sign in, webauthn.create for registration/linking)
    const allowedTypes = ['webauthn.get', 'webauthn.create'];
    if (!allowedTypes.includes(clientData.type)) {
      const err = new Error(`不正なWebAuthnタイプです: ${clientData.type}`);
      err.status = 400;
      throw err;
    }

    // 3. Verify origin against the RP ID bound to the challenge
    const expectedRpId = pending.rpId;
    if (!originMatchesRpId(clientData.origin, expectedRpId)) {
      throw fail('パスキーのオリジンが一致しません。', 400, 'origin_mismatch');
    }

    const clientDataJSONBuf = Buffer.from(clientDataJSONRaw, 'base64url');

    if (clientData.type === 'webauthn.create') {
      return this._verifyRegistration({
        credentialId,
        payload,
        response,
        clientDataJSONBuf,
        expectedRpId,
      });
    }
    return this._verifyAssertion({
      req,
      credentialId,
      payload,
      response,
      clientDataJSONBuf,
      expectedRpId,
      context,
    });
  }

  // 登録・連携: attestationObject から公開鍵を取り出し、rpIdHash と
  // チャレンジ済みオリジンを確認する。公開鍵は連携情報として保存され、
  // 次回以降のログインで署名検証に使われる。
  _verifyRegistration({ credentialId, payload, response, clientDataJSONBuf, expectedRpId }) {
    if (!response.attestationObject) {
      throw fail('アテステーションデータ (attestationObject) が不足しています。');
    }
    let attestation;
    try {
      attestation = parseAttestationObject(Buffer.from(response.attestationObject, 'base64url'));
    } catch (error) {
      throw fail(error.message || 'attestationObject の形式が不正です。');
    }
    let authData;
    try {
      authData = parseAuthenticatorData(attestation.authData);
    } catch (error) {
      throw fail(error.message || 'authenticatorData の形式が不正です。');
    }
    if (!rpIdHashMatches(attestation.authData, expectedRpId)) {
      throw fail('パスキーの RP ID が一致しません。', 400, 'rp_id_mismatch');
    }
    if (!authData.userPresent) {
      throw fail('パスキー登録時のユーザー存在確認 (User Present) が確認できませんでした。');
    }
    const attested = authData.attestedCredentialData;
    if (!attested) {
      throw fail('アテステーションに公開鍵が含まれていません。');
    }
    const attestedCredentialId = attested.credentialId.toString('base64url');
    if (attestedCredentialId !== credentialId) {
      throw fail('パスキーの資格情報 ID が一致しません。', 400, 'credential_id_mismatch');
    }
    // packed の自己署名（証明書なし）は、取り出した公開鍵で検証できる。
    if (attestation.fmt === 'packed' && !attestation.attStmt.has('x5c')) {
      const signature = attestation.attStmt.get('sig');
      if (!Buffer.isBuffer(signature) || !verifySignature({
        coseKey: attested.cosePublicKey,
        authenticatorData: attestation.authData,
        clientDataJSON: clientDataJSONBuf,
        signature,
      })) {
        throw fail('アテステーションの署名検証に失敗しました。', 400, 'attestation_signature_invalid');
      }
    }

    return {
      success: true,
      identity: {
        authProvider: 'passkey',
        externalId: credentialId,
        name: payload.name || 'Passkey User',
      },
      profile: {
        credentialId,
        rawId: payload.rawId || null,
        type: payload.type || 'public-key',
        publicKeyCose: attested.cosePublicKeyRaw.toString('base64url'),
        signCount: authData.signCount,
      },
    };
  }

  // ログイン: 保存済み公開鍵で署名を検証し、rpIdHash・オリジン・
  // 署名カウンタ（単調増加）まで確認する。公開鍵が保存されていない
  // 旧来の連携は検証できないため、連携し直しを求める。
  async _verifyAssertion({ req, credentialId, payload, response, clientDataJSONBuf, expectedRpId, context }) {
    const authenticatorDataRaw = response.authenticatorData;
    if (!authenticatorDataRaw) {
      throw fail('認証器データ (authenticatorData) が不足しています。');
    }
    if (!response.signature) {
      throw fail('パスキーの署名 (signature) が不足しています。');
    }
    const authDataBuf = Buffer.from(authenticatorDataRaw, 'base64url');
    let authData;
    try {
      authData = parseAuthenticatorData(authDataBuf);
    } catch (error) {
      throw fail(error.message || 'authenticatorData の形式が不正です。');
    }
    if (!rpIdHashMatches(authDataBuf, expectedRpId)) {
      throw fail('パスキーの RP ID が一致しません。', 400, 'rp_id_mismatch');
    }
    if (!authData.userPresent) {
      throw fail('パスキー認証時のユーザー存在確認 (User Present) が確認できませんでした。');
    }

    const db = context?.db || req?.app?.locals?.dbAdapter;
    if (!db || typeof db.getAuthProviderRecord !== 'function') {
      throw fail('パスキーの検証情報を取得できません。', 500, 'passkey_verification_unavailable');
    }
    const record = await db.getAuthProviderRecord('passkey', credentialId);
    const storedProfile = record?.providerProfile || {};
    if (!storedProfile.publicKeyCose) {
      throw fail('このパスキーは現在の検証方式に対応していません。ログイン中の端末から連携し直してください。', 400, 'passkey_reregistration_required');
    }
    let coseKey;
    try {
      coseKey = decodeCbor(Buffer.from(storedProfile.publicKeyCose, 'base64url'), 0).value;
    } catch (_) {
      throw fail('保存されているパスキーの公開鍵が不正です。連携し直してください。', 400, 'passkey_reregistration_required');
    }
    const signatureValid = verifySignature({
      coseKey,
      authenticatorData: authDataBuf,
      clientDataJSON: clientDataJSONBuf,
      signature: Buffer.from(response.signature, 'base64url'),
    });
    if (!signatureValid) {
      throw fail('パスキーの署名検証に失敗しました。', 401, 'signature_invalid');
    }

    const storedSignCount = Number(storedProfile.signCount) || 0;
    if ((storedSignCount > 0 || authData.signCount > 0) && authData.signCount <= storedSignCount) {
      throw fail('パスキーの署名カウンタが巻き戻っています。', 401, 'sign_count_regression');
    }
    if (typeof db.updateAuthProviderProfile === 'function') {
      try {
        await db.updateAuthProviderProfile('passkey', credentialId, {
          ...storedProfile,
          signCount: authData.signCount,
        });
      } catch (error) {
        console.warn('[passkey] failed to persist sign count:', error?.message || error);
      }
    }

    return {
      success: true,
      identity: {
        authProvider: 'passkey',
        externalId: credentialId,
        name: payload.name || 'Passkey User',
      },
      profile: {
        credentialId,
        rawId: payload.rawId || null,
        type: payload.type || 'public-key',
        signCount: authData.signCount,
      },
    };
  }

  async resolveUser(db, authResult, context = {}) {
    const { identity } = authResult;
    const credentialId = identity?.externalId;
    if (!credentialId) {
      const err = new Error('パスキーの認証情報が不足しています。');
      err.status = 400;
      throw err;
    }

    let existingUser = null;
    if (typeof db.findUserByAuthProvider === 'function') {
      existingUser = await db.findUserByAuthProvider(this.name, credentialId);
    } else if (typeof db.getUserByExternalId === 'function') {
      existingUser = await db.getUserByExternalId(this.name, credentialId);
    }

    if (!existingUser) {
      const err = new Error('このパスキーに紐付けられているアカウントが見つかりません。先にログインして設定画面からパスキーを連携してください。');
      err.status = 404;
      err.code = 'user_not_found';
      throw err;
    }

    return existingUser;
  }
}

module.exports = PasskeyAuthProvider;
