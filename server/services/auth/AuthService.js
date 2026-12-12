'use strict';

const { defaultRegistry } = require('./AuthProviderRegistry');
const { createKeyedLock } = require('../../utils/keyedLock');

// 同じ宛先への再認証は検証から消費まで直列化し、並行実行で
// 1つのコードを複数回使えないようにする。
const runReauthVerifySerialized = createKeyedLock();

function reauthDestinationOf(payload = {}) {
  return payload.email ?? payload.phone
    ?? payload.attenId ?? payload.id ?? payload.username ?? null;
}

// 方式の正規化を使う。持たない登録では前後空白の除去と小文字化だけに留める。
function normalizeReauthDestination(provider, value) {
  return typeof provider.normalizeDestination === 'function'
    ? provider.normalizeDestination(value)
    : String(value ?? '').trim().toLowerCase();
}

class AuthService {
  constructor({ registry = defaultRegistry, config } = {}) {
    this.registry = registry;
    this.config = config;
  }

  /**
   * Get all enabled auth providers config for public clients.
   * @param {import('express').Request} req
   * @returns {object[]}
   */
  getPublicProviders(req = null) {
    return this.registry.getPublicProvidersConfig(this.config, req);
  }

  /**
   * Initiate authentication with the specified provider.
   * @param {string} providerName
   * @param {import('express').Request} req
   * @param {object} payload
   * @param {object} context
   * @returns {Promise<object>}
   */
  async initiate(providerName, req, payload = {}, context = {}) {
    const provider = this.registry.getProvider(providerName);
    if (!provider) {
      const err = new Error(`未対応の認証方式です: ${providerName}`);
      err.status = 400;
      err.code = 'unsupported_auth_provider';
      throw err;
    }

    const cfg = context.config || this.config;
    if (!provider.isEnabled(cfg, req)) {
      const err = new Error(`この認証方式は無効化されています: ${providerName}`);
      err.status = 403;
      err.code = 'auth_provider_disabled';
      throw err;
    }

    return await provider.initiate(req, payload, {
      config: cfg,
      ...context,
    });
  }

  /**
   * Verify authentication with the specified provider and resolve user.
   * @param {string} providerName
   * @param {import('express').Request} req
   * @param {object} payload
   * @param {object} context
   * @returns {Promise<{ user: object, authResult: object }>}
   */
  async verifyAndResolveUser(providerName, req, payload = {}, context = {}) {
    const provider = this.registry.getProvider(providerName);
    if (!provider) {
      const err = new Error(`未対応の認証方式です: ${providerName}`);
      err.status = 400;
      err.code = 'unsupported_auth_provider';
      throw err;
    }

    const cfg = context.config || this.config;
    if (!provider.isEnabled(cfg, req)) {
      const err = new Error(`この認証方式は無効化されています: ${providerName}`);
      err.status = 403;
      err.code = 'auth_provider_disabled';
      throw err;
    }

    const authResult = await provider.verify(req, payload, {
      config: cfg,
      ...context,
    });

    if (!authResult || authResult.success !== true) {
      const err = new Error(authResult?.error || '認証に失敗しました。');
      err.status = 400;
      throw err;
    }

    const db = context.db || req.app?.locals?.dbAdapter;
    if (!db) {
      throw new Error('Database adapter is required to resolve user');
    }

    const user = await provider.resolveUser(db, authResult, {
      config: cfg,
      ...context,
    });

    return { user, authResult };
  }

  /**
   * Get all linked authentication providers for a user.
   * @param {number|string} userId
   * @param {object} db
   * @returns {Promise<object[]>}
   */
  async getLinkedProviders(userId, db) {
    if (!db) {
      return [];
    }
    let providers = [];
    if (typeof db.getUserAuthProviders === 'function') {
      providers = await db.getUserAuthProviders(userId);
    }
    const user = typeof db.getUserById === 'function' ? await db.getUserById(userId) : null;
    if (user && user.scid) {
      const hasScratch = providers.some((p) => String(p.provider).toLowerCase() === 'scratch');
      if (!hasScratch) {
        providers.unshift({
          id: 0,
          provider: 'scratch',
          providerUserId: user.scid,
          isPrimary: providers.length === 0,
          createdAt: user.createdAt || user.created_at || new Date(),
        });
      }
    }
    return providers.map((p) => {
      const providerInstance = this.registry.getProvider(p.provider);
      return {
        id: p.id,
        provider: p.provider,
        providerDisplayName: providerInstance?.displayName || p.provider,
        canCreateAccount: Boolean(providerInstance?.canCreateAccount),
        providerUserId: p.providerUserId,
        isPrimary: Boolean(p.isPrimary),
        linkedAt: p.createdAt || p.created_at,
      };
    });
  }

  /**
   * Link an additional authentication provider to an existing logged-in account.
   * @param {string} providerName
   * @param {number|string} userId
   * @param {import('express').Request} req
   * @param {object} payload
   * @param {object} context
   * @returns {Promise<object>}
   */
  async linkProvider(providerName, userId, req, payload = {}, context = {}) {
    const provider = this.registry.getProvider(providerName);
    if (!provider) {
      const err = new Error(`未対応の認証方式です: ${providerName}`);
      err.status = 400;
      err.code = 'unsupported_auth_provider';
      throw err;
    }

    const cfg = context.config || this.config;
    if (!provider.isEnabled(cfg, req)) {
      const err = new Error(`この認証方式は無効化されています: ${providerName}`);
      err.status = 403;
      err.code = 'auth_provider_disabled';
      throw err;
    }

    const authResult = await provider.verify(req, payload, {
      config: cfg,
      ...context,
    });

    if (!authResult || authResult.success !== true) {
      const err = new Error(authResult?.error || '認証に失敗しました。');
      err.status = 400;
      throw err;
    }

    const db = context.db || req.app?.locals?.dbAdapter;
    if (!db || typeof db.linkAuthProvider !== 'function') {
      throw new Error('Database adapter does not support linking auth providers');
    }

    const { identity, profile } = authResult;
    const providerUserId = identity.externalId || identity.scid;

    provider.consumeVerification?.(authResult);
    const record = await db.linkAuthProvider(
      userId,
      identity.authProvider || providerName,
      providerUserId,
      profile || {},
    );

    return {
      success: true,
      linkedProvider: {
        id: record.id,
        provider: record.provider,
        providerDisplayName: provider.displayName,
        providerUserId: record.providerUserId,
        linkedAt: record.createdAt || record.created_at,
      },
    };
  }

  // 再認証に使えるのは、アカウントに紐付いた作成可能なログイン手段だけ。
  async assertReauthProvider(providerName, userId, db, payload = {}) {
    const provider = this.registry.getProvider(providerName);
    if (!provider || !provider.canCreateAccount) {
      const err = new Error('この認証方式では本人確認できません。');
      err.status = 403;
      err.code = 'reauth_provider_not_allowed';
      throw err;
    }
    const linked = (await this.getLinkedProviders(userId, db))
      .filter((p) => String(p.provider).toLowerCase() === String(providerName).toLowerCase()
        && p.canCreateAccount);
    if (linked.length === 0) {
      const err = new Error('この認証方式では本人確認できません。');
      err.status = 403;
      err.code = 'reauth_provider_not_linked';
      throw err;
    }
    // 宛先を指定する方式では、紐付いた宛先以外へコードを送らせない。
    // 正規化は方式ごとに行う。共通の正規化でハイフン等を落とすと別宛先と一致する。
    // 方式が正規化を持たない登録（素のオブジェクト等）でも落とさない。
    const destination = reauthDestinationOf(payload);
    const normalizeDestination = (value) => normalizeReauthDestination(provider, value);
    if (destination != null && String(destination).trim() !== ''
      && !linked.some((p) => normalizeDestination(p.providerUserId)
        === normalizeDestination(destination))) {
      const err = new Error('この認証方式では本人確認できません。');
      err.status = 403;
      err.code = 'reauth_destination_mismatch';
      throw err;
    }
    return provider;
  }

  async initiateReauth(providerName, userId, req, payload = {}, context = {}) {
    const db = context.db || req.app?.locals?.dbAdapter;
    await this.assertReauthProvider(providerName, userId, db, payload);
    return this.initiate(providerName, req, payload, context);
  }

  // ログイン手段で本人確認し、紐付いたアイデンティティであることまで確かめる。
  async verifyReauth(providerName, userId, req, payload = {}, context = {}) {
    const db = context.db || req.app?.locals?.dbAdapter;
    const provider = await this.assertReauthProvider(providerName, userId, db);
    const destination = reauthDestinationOf(payload);
    const lockKey = destination != null && String(destination).trim() !== ''
      ? `${String(providerName).toLowerCase()}:${normalizeReauthDestination(provider, destination)}`
      : `${String(providerName).toLowerCase()}:user:${userId}`;
    // 検証から消費までを宛先単位で直列化し、並行実行で同じコードを複数回使えないようにする。
    return runReauthVerifySerialized(lockKey, async () => {
      const cfg = context.config || this.config;
      if (!provider.isEnabled(cfg, req)) {
        const err = new Error(`この認証方式は無効化されています: ${providerName}`);
        err.status = 403;
        err.code = 'auth_provider_disabled';
        throw err;
      }
      const authResult = await provider.verify(req, payload, {
        config: cfg,
        ...context,
      });
      if (!authResult || authResult.success !== true) {
        const err = new Error(authResult?.error || '認証に失敗しました。');
        err.status = 400;
        throw err;
      }
      const identity = authResult.identity || {};
      const providerUserId = identity.externalId || identity.scid;
      const linked = (await this.getLinkedProviders(userId, db))
        .filter((p) => String(p.provider).toLowerCase() === String(providerName).toLowerCase()
          && p.canCreateAccount);
      if (!providerUserId || !linked.some((p) => String(p.providerUserId).toLowerCase()
        === String(providerUserId).toLowerCase())) {
        const err = new Error('本人確認できませんでした。');
        err.status = 403;
        err.code = 'reauth_identity_mismatch';
        throw err;
      }
      provider.consumeVerification?.(authResult);
      return { success: true, provider: providerName };
    });
  }

  /**
   * Unlink an authentication provider from an account.
   * @param {string} providerName
   * @param {number|string} userId
   * @param {object} db
   * @param {string|null} [providerUserId]
   * @returns {Promise<object>}
   */
  async unlinkProvider(providerName, userId, db, providerUserId = null) {
    if (!db || typeof db.unlinkAuthProvider !== 'function') {
      throw new Error('Database adapter does not support unlinking auth providers');
    }

    // アカウントを作成できる認証方法は最低1つ残す。
    // 作成できる方法のアイデンティティが外れると、同じアイデンティティで
    // アカウントを作り直せてしまうため。
    const linked = await this.getLinkedProviders(userId, db);
    const targetName = String(providerName).toLowerCase();
    const isTarget = (p) => String(p.provider).toLowerCase() === targetName
      && (providerUserId == null
        || String(p.providerUserId).toLowerCase() === String(providerUserId).toLowerCase());
    const removed = linked.filter(isTarget);
    const remaining = linked.filter((p) => !isTarget(p));
    if (removed.some((p) => p.canCreateAccount)
      && !remaining.some((p) => p.canCreateAccount)) {
      const err = new Error('アカウントを作成できる認証方法を最低1つ残してください。');
      err.status = 400;
      err.code = 'cannot_unlink_last_signup_provider';
      throw err;
    }

    return await db.unlinkAuthProvider(userId, providerName, providerUserId);
  }
}

module.exports = AuthService;
