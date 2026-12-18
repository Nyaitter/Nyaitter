'use strict';

const crypto = require('crypto');
const BaseAuthProvider = require('./BaseAuthProvider');
const { isInviteRequired } = require('../RegistrationInvites');
const { getPublicUrl } = require('../../../utils/nyaitterAddress');
const { readResponseJson } = require('../../../utils/boundedResponse');

const STATE_TTL_MS = 10 * 60 * 1000;
const PENDING_TTL_MS = 10 * 60 * 1000;
const MAX_TOKEN_LENGTH = 4096;

function base64url(buffer) {
  return Buffer.from(buffer).toString('base64url');
}

function fromBase64url(value) {
  return Buffer.from(String(value), 'base64url');
}

/**
 * Shared OAuth 2.0 Authorization Code + PKCE implementation for redirect-based
 * identity providers. The state token is encrypted with the provider client
 * secret, so no server-side session store is needed and any instance that
 * shares the client credentials can complete the flow.
 */
class OAuth2ProviderBase extends BaseAuthProvider {
  static _jwksCache = new Map();
  constructor({ authorizeUrl, tokenUrl, userinfoUrl, scope, configKey = null, jwksUrl = null, issuers = null }) {
    super();
    this.authorizeUrl = authorizeUrl;
    this.tokenUrl = tokenUrl;
    this.userinfoUrl = userinfoUrl;
    this.scope = scope;
    this.configKey = configKey || this.name;
    this.jwksUrl = jwksUrl;
    this.issuers = issuers;
  }

  _browserBinding(req) {
    const ip = String(req?.ip || req?.socket?.remoteAddress || '').replace(/^::ffff:/, '');
    const userAgent = String(req?.headers?.['user-agent'] || '');
    if (!ip && !userAgent) return null;
    return crypto.createHash('sha256').update(`${ip}\n${userAgent}`).digest('base64url');
  }

  _jwksEndpoint(config) {
    if (!this.jwksUrl) return null;
    const tenant = String(this._methodConfig(config).tenant || 'common').trim();
    return this.jwksUrl.replace('{tenant}', encodeURIComponent(tenant || 'common'));
  }

  async _fetchJwks(url) {
    const cache = OAuth2ProviderBase._jwksCache;
    const cached = cache.get(url);
    if (cached && cached.expiresAt > Date.now()) return cached.keys;
    const response = await fetch(url, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw new Error('jwks fetch failed');
    const data = await readResponseJson(response, 1024 * 1024);
    const keys = Array.isArray(data?.keys) ? data.keys : [];
    cache.set(url, { keys, expiresAt: Date.now() + 60 * 60 * 1000 });
    return keys;
  }

  async _verifyIdToken(idToken, config) {
    const fail = () => {
      const err = new Error('認証応答の検証に失敗しました。もう一度ログインしてください。');
      err.status = 400;
      err.code = 'oauth_id_token_invalid';
      throw err;
    };
    if (typeof idToken !== 'string') return null;
    const parts = idToken.split('.');
    if (parts.length !== 3) fail();
    let header;
    let payload;
    try {
      header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
      payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    } catch (_) {
      fail();
    }
    const jwksUrl = this._jwksEndpoint(config);
    if (jwksUrl) {
      if (header.alg !== 'RS256' || !header.kid) fail();
      let keys;
      try {
        keys = await this._fetchJwks(jwksUrl);
      } catch (_) {
        fail();
      }
      const jwk = keys.find((key) => key.kid === header.kid && key.kty === 'RSA');
      if (!jwk) fail();
      let verified = false;
      try {
        const publicKey = crypto.createPublicKey({ key: jwk, format: 'jwk' });
        verified = crypto.verify(
          'RSA-SHA256',
          Buffer.from(`${parts[0]}.${parts[1]}`),
          publicKey,
          Buffer.from(parts[2], 'base64url'),
        );
      } catch (_) {
        verified = false;
      }
      if (!verified) fail();
    }
    const nowSeconds = Math.floor(Date.now() / 1000);
    if (typeof payload.exp !== 'number' || payload.exp <= nowSeconds) fail();
    if (Array.isArray(this.issuers) && this.issuers.length > 0
      && !this.issuers.includes(payload.iss)) fail();
    return payload;
  }

  _methodConfig(config) {
    return config?.auth?.methods?.[this.configKey] || {};
  }

  isEnabled(config) {
    const method = this._methodConfig(config);
    return Boolean(method.enabled && method.clientId && method.clientSecret);
  }

  getPublicConfig(config, req = null) {
    return {
      name: this.name,
      displayName: this.displayName,
      enabled: this.isEnabled(config, req),
      allowSignup: this.isSignupAllowed(config, req),
      type: 'redirect',
      turnstileRequired: Boolean(config?.turnstile?.enabled),
    };
  }

  _key(config) {
    const secret = String(this._methodConfig(config).clientSecret || '');
    return crypto.createHash('sha256').update(`nyaitter-oauth:${this.name}:${secret}`).digest();
  }

  _seal(payload, config) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this._key(config), iv);
    cipher.setAAD(Buffer.from(this.name));
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
    const sealed = [base64url(iv), base64url(encrypted), base64url(cipher.getAuthTag())].join('.');
    return `${this.name}.${sealed}`;
  }

  _open(token, config) {
    if (typeof token !== 'string' || token.length === 0 || token.length > MAX_TOKEN_LENGTH) return null;
    const prefix = `${this.name}.`;
    if (!token.startsWith(prefix)) return null;
    const parts = token.slice(prefix.length).split('.');
    if (parts.length !== 3) return null;
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', this._key(config), fromBase64url(parts[0]));
      decipher.setAAD(Buffer.from(this.name));
      decipher.setAuthTag(fromBase64url(parts[2]));
      const decrypted = Buffer.concat([decipher.update(fromBase64url(parts[1])), decipher.final()]);
      const payload = JSON.parse(decrypted.toString('utf8'));
      if (!payload || payload.p !== this.name || typeof payload.exp !== 'number' || payload.exp <= Date.now()) {
        return null;
      }
      return payload;
    } catch (_) {
      return null;
    }
  }

  _redirectUri(req, config) {
    const configured = String(this._methodConfig(config).redirectUri || '').trim();
    if (configured) return configured;
    const base = getPublicUrl(req).replace(/\/+$/, '');
    return `${base}/?oauth=${encodeURIComponent(this.name)}`;
  }

  _authorizeEndpoint(config) {
    const tenant = String(this._methodConfig(config).tenant || '').trim();
    return tenant ? this.authorizeUrl.replace('{tenant}', encodeURIComponent(tenant)) : this.authorizeUrl;
  }

  _tokenEndpoint(config) {
    const tenant = String(this._methodConfig(config).tenant || '').trim();
    return tenant ? this.tokenUrl.replace('{tenant}', encodeURIComponent(tenant)) : this.tokenUrl;
  }

  _authorizationScope(context) {
    return this.scope;
  }

  async initiate(req, payload = {}, context = {}) {
    const { config, verifyTurnstile } = context;
    if (config?.turnstile?.enabled && typeof verifyTurnstile === 'function') {
      const turnstileResult = await verifyTurnstile(payload.turnstile_token);
      if (turnstileResult.success !== true) {
        const err = new Error('Turnstileチャレンジを完了してください。');
        err.status = 400;
        err.code = 'turnstile_required';
        throw err;
      }
    }

    const method = this._methodConfig(config);
    const redirectUri = this._redirectUri(req, config);
    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const nonce = crypto.randomBytes(16).toString('base64url');
    const state = this._seal({
      p: this.name,
      v: verifier,
      n: nonce,
      r: redirectUri,
      b: this._browserBinding(req),
      l: context.oauthLinkBinding || null,
      exp: Date.now() + STATE_TTL_MS,
    }, config);

    const params = new URLSearchParams({
      client_id: String(method.clientId),
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: this._authorizationScope(context),
      state,
      nonce,
      code_challenge: challenge,
      code_challenge_method: 'S256',
    });
    if (this.name === 'google') {
      params.set('access_type', 'online');
      params.set('prompt', 'select_account');
    } else if (this.name === 'microsoft') {
      params.set('response_mode', 'query');
      params.set('prompt', 'select_account');
    }

    return {
      success: true,
      auth_url: `${this._authorizeEndpoint(config)}?${params.toString()}`,
      state,
    };
  }

  async _exchangeCode(code, redirectUri, statePayload, config) {
    const method = this._methodConfig(config);
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: String(method.clientId),
      client_secret: String(method.clientSecret),
      code_verifier: statePayload.v,
    });
    const response = await fetch(this._tokenEndpoint(config), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body,
      signal: AbortSignal.timeout(10000),
    });
    const data = await readResponseJson(response, 1024 * 1024).catch(() => ({}));
    if (!response.ok || !data.access_token) {
      const providerError = String(data.error || '').slice(0, 80);
      const err = new Error('認証プロバイダーでのトークン交換に失敗しました。');
      err.status = 400;
      err.code = 'oauth_token_exchange_failed';
      err.providerError = providerError || undefined;
      throw err;
    }
    return data;
  }

  _decodeIdToken(idToken) {
    if (typeof idToken !== 'string') return null;
    const parts = idToken.split('.');
    if (parts.length !== 3) return null;
    try {
      return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    } catch (_) {
      return null;
    }
  }

  async _fetchUserInfo(accessToken, idToken, statePayload, config) {
    let info = null;
    try {
      const response = await fetch(this.userinfoUrl, {
        headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(10000),
      });
      if (response.ok) info = await readResponseJson(response, 1024 * 1024).catch(() => null);
    } catch (_) {
      info = null;
    }

    const idPayload = idToken ? await this._verifyIdToken(idToken, config) : null;
    if (idPayload && info?.sub && idPayload.sub && String(info.sub) !== String(idPayload.sub)) {
      const err = new Error('認証応答の検証に失敗しました。もう一度ログインしてください。');
      err.status = 400;
      err.code = 'oauth_subject_mismatch';
      throw err;
    }
    if (idPayload) {
      if (statePayload.n && idPayload.nonce !== statePayload.n) {
        const err = new Error('認証応答の検証に失敗しました。もう一度ログインしてください。');
        err.status = 400;
        err.code = 'oauth_nonce_mismatch';
        throw err;
      }
      const audience = Array.isArray(idPayload.aud) ? idPayload.aud : [idPayload.aud];
      const method = this._methodConfig(config);
      if (!audience.includes(String(method.clientId))) {
        const err = new Error('認証応答の検証に失敗しました。もう一度ログインしてください。');
        err.status = 400;
        err.code = 'oauth_audience_mismatch';
        throw err;
      }
    }

    const merged = { ...(idPayload || {}), ...(info || {}) };
    const externalId = merged.sub || merged.oid || merged.id;
    if (!externalId) {
      const err = new Error('認証プロバイダーからユーザー情報を取得できませんでした。');
      err.status = 400;
      err.code = 'oauth_userinfo_failed';
      throw err;
    }

    const rawEmail = merged.email || merged.preferred_username || merged.upn || '';
    const email = typeof rawEmail === 'string' && rawEmail.includes('@') ? rawEmail.trim() : '';
    if (!email) {
      const err = new Error('認証プロバイダーのアカウントにメールアドレスが設定されていません。');
      err.status = 400;
      err.code = 'oauth_email_required';
      throw err;
    }
    if (merged.email_verified === false || merged.email_verified === 'false') {
      const err = new Error('メールアドレスが未確認のためログインできません。認証プロバイダーで確認を完了してください。');
      err.status = 403;
      err.code = 'oauth_email_unverified';
      throw err;
    }

    const name = String(merged.name || merged.display_name || merged.given_name || '').trim();
    return {
      externalId: String(externalId),
      email,
      name,
      picture: merged.picture || null,
      emailVerified: merged.email_verified !== false && merged.email_verified !== 'false',
    };
  }

  async verify(req, payload = {}, context = {}) {
    const { config } = context;

    if (payload.pending_token) {
      const pending = this._open(payload.pending_token, config);
      if (context.oauthLinkBinding || !pending || pending.t !== 'pending' || !pending.identity
        || (pending.b && pending.b !== this._browserBinding(req))) {
        const err = new Error('認証の続行情報が無効か期限切れです。もう一度ログインしてください。');
        err.status = 400;
        err.code = 'oauth_pending_invalid';
        throw err;
      }
      return {
        success: true,
        identity: pending.identity,
        profile: pending.profile || null,
      };
    }

    const code = String(payload.code || '').trim();
    if (!code) {
      const err = new Error('認証コードが必要です。');
      err.status = 400;
      err.code = 'oauth_code_required';
      throw err;
    }
    if (code.length > 4096) {
      const err = new Error('認証コードが不正です。');
      err.status = 400;
      err.code = 'oauth_code_invalid';
      throw err;
    }

    const statePayload = this._open(payload.state, config);
    if (!statePayload || statePayload.p !== this.name || !statePayload.v || !statePayload.r
        || (statePayload.l || null) !== (context.oauthLinkBinding || null)) {
      const err = new Error('認証の状態を確認できませんでした。もう一度ログインしてください。');
      err.status = 400;
      err.code = 'oauth_state_invalid';
      throw err;
    }

    if (statePayload.b && statePayload.b !== this._browserBinding(req)) {
      const err = new Error('認証の状態を確認できませんでした。もう一度ログインしてください。');
      err.status = 400;
      err.code = 'oauth_state_invalid';
      throw err;
    }

    const tokenData = await this._exchangeCode(code, statePayload.r, statePayload, config);
    const user = await this._fetchUserInfo(tokenData.access_token, tokenData.id_token, statePayload, config);
    let providerDomain = null;
    try {
      providerDomain = new URL(`https://${user.email.split('@').pop()}`).hostname;
    } catch (_) {
      providerDomain = null;
    }

    return {
      success: true,
      identity: {
        authProvider: this.name,
        externalId: user.externalId,
        name: user.name,
        email: user.email,
        providerDomain,
      },
      profile: {
        sub: user.externalId,
        name: user.name,
        email: user.email,
        email_verified: user.emailVerified,
        picture: user.picture,
      },
    };
  }

  async _findExistingUser(db, providerName, providerUserId) {
    if (typeof db.findUserByAuthProvider === 'function') {
      return await db.findUserByAuthProvider(providerName, providerUserId);
    }
    if (typeof db.getUserByExternalId === 'function') {
      return await db.getUserByExternalId(providerName, providerUserId);
    }
    return null;
  }

  async resolveUser(db, authResult, context = {}) {
    if (isInviteRequired(context.config) || context.registrationOnly) {
      return super.resolveUser(db, authResult, { ...context, requireProvidedName: true });
    }

    const { identity, profile } = authResult;
    const providerName = identity.authProvider || this.name;
    const providerUserId = identity.externalId || identity.scid;
    const providedName = String(context.payload?.name || context.payload?.username || '').trim();

    const pending = () => context.payload?.pending_token || this._seal({
      p: this.name,
      t: 'pending',
      identity,
      profile: profile || null,
      b: this._browserBinding(context.req),
      exp: Date.now() + PENDING_TTL_MS,
    }, context.config || {});

    if (providedName) {
      authResult.identity = { ...identity, name: providedName };
    } else {
      const existing = await this._findExistingUser(db, providerName, providerUserId);
      if (!existing) {
        const err = new Error('ユーザー名を設定してください。');
        err.status = 400;
        err.code = 'username_required';
        err.pendingToken = pending();
        throw err;
      }
    }

    return super.resolveUser(db, authResult, {
      ...context,
      payload: { ...(context.payload || {}), name: providedName || undefined },
    });
  }
}

module.exports = OAuth2ProviderBase;
