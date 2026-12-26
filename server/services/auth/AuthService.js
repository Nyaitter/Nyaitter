'use strict';

const { defaultRegistry } = require('./AuthProviderRegistry');
const { createKeyedLock } = require('../../utils/keyedLock');
const { isInviteRequired, isSignupInviteError } = require('./RegistrationInvites');
const { PendingSignups, invalidSignup, signupUnavailable } = require('./PendingSignups');

const runUnlink = createKeyedLock();
const { githubLoginAssociation, githubApplicationAssociation, githubPrimary } = require('./githubAssociation');

function permitsGithubLink(provider, cfg, req, context) {
  if (!context.oauthLinkBinding) return false;
  return context.githubPurpose === 'login' ? provider.isEnabled(cfg, req) : contributorEnabled(cfg);
}
const { enabled: contributorEnabled } = require('../ContributorBadgeService');

class AuthService {
  constructor({ registry = defaultRegistry, config } = {}) {
    this.registry = registry;
    this.config = config;
    this.pendingSignups = new PendingSignups();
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
    if (providerName === 'github' && context.oauthLinkBinding
      ? !permitsGithubLink(provider, cfg, req, context)
      : !provider.isEnabled(cfg, req)) {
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
    const db = context.db || req?.app?.locals?.dbAdapter;
    const resolveContext = { ...context, config: cfg, req, payload: context.payload || payload };
    if (Object.hasOwn(payload || {}, 'signup_pending_token')) {
      return this._continueSignup(provider, db, payload, resolveContext);
    }

    if (!provider.isEnabled(cfg, req)) {
      const err = new Error(`この認証方式は無効化されています: ${providerName}`);
      err.status = 403;
      err.code = 'auth_provider_disabled';
      throw err;
    }

    const authResult = await provider.verify(req, payload, {
      ...context, config: cfg,
    });

    if (!authResult || authResult.success !== true) {
      const err = new Error(authResult?.error || '認証に失敗しました。');
      err.status = 400;
      throw err;
    }
    if (!db) throw new Error('Database adapter is required to resolve user');

    try {
      const user = await provider.resolveUser(db, authResult, resolveContext);
      return { user, authResult };
    } catch (error) {
      if (resolveContext.signupBrowserBinding && this._canContinueSignup(provider, resolveContext)
        && (isSignupInviteError(error) || (error.code === 'username_required' && error.signupNameRequired === true))) {
        if (typeof db.createUserWithSignupInvite !== 'function') throw signupUnavailable();
        const browser = resolveContext.signupBrowserBinding();
        const submittedName = !error.signupNameRequired
          ? (resolveContext.payload?.name || resolveContext.payload?.username) : undefined;
        error.signupPendingToken = this.pendingSignups.issue(provider.name, browser.value, authResult, submittedName);
        browser.refresh();
      }
      throw error;
    }
  }

  _canContinueSignup(provider, { config, req }) {
    return isInviteRequired(config) && provider.canContinueSignup
      && provider.isEnabled(config, req) && provider.isSignupAllowed(config, req);
  }

  async _continueSignup(provider, db, payload, context) {
    const token = payload.signup_pending_token;
    const pending = this.pendingSignups.take(provider.name, context.signupBrowserBinding?.().value, token);
    const assertCurrent = () => {
      pending.assertCurrent();
      if (!this._canContinueSignup(provider, context)) throw invalidSignup();
    };
    let retry = false;
    try {
      assertCurrent();
      if (typeof db?.createUserWithSignupInvite !== 'function') throw signupUnavailable();
      const user = await provider.resolveUser(db, pending.authResult, {
        ...context,
        registrationOnly: { assertCurrent },
        payload: {
          invite_code: payload.invite_code,
          name: typeof payload.name === 'string' && payload.name.trim() ? payload.name : pending.name,
        },
      });
      return { user, authResult: pending.authResult };
    } catch (error) {
      if (isSignupInviteError(error) || (error.code === 'username_required' && error.signupNameRequired === true)) {
        assertCurrent();
        retry = true;
        error.signupPendingToken = token;
      }
      throw error;
    } finally {
      pending.finish(retry);
    }
  }

  /**
   * Get all linked authentication providers for a user.
   * @param {number|string} userId
   * @param {object} db
   * @returns {Promise<object[]>}
   */
  async getLinkedProviders(userId, db, req = null) {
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
      const canSignIn = Boolean(providerInstance?.isEnabled(this.config, req))
        && (p.provider !== 'github' || githubLoginAssociation(p.providerProfile, user, p.providerUserId));
      return {
        id: p.id,
        provider: p.provider,
        providerDisplayName: providerInstance?.displayName || p.provider,
        canSignIn,
        canCreateAccount: canSignIn && Boolean(providerInstance.canCreateAccount),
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
    if (providerName === 'github' && context.oauthLinkBinding
      ? !permitsGithubLink(provider, cfg, req, context)
      : !provider.isEnabled(cfg, req)) {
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
    const record = providerName === 'github'
      ? await runUnlink(String(userId), async () => {
        const current = await db.getAuthProviderRecord('github', providerUserId);
        if (current && Number(current.userId) !== Number(userId)) {
          throw Object.assign(new Error('この認証情報は既に他のアカウントに紐付けられています。'), { status: 409 });
        }
        const user = await db.getUserById(userId);
        const saved = current?.providerProfile || {};
        const githubLogin = context.githubPurpose === 'login' || githubLoginAssociation(saved, user, providerUserId);
        const githubApplication = context.githubPurpose !== 'login' || Boolean(current && githubApplicationAssociation(saved));
        return db.linkAuthProvider(userId, 'github', providerUserId, {
          ...saved,
          // GitHub の安定 ID と用途だけを保持する。OAuth トークンは保存しない。
          sub: String(providerUserId), githubLogin, githubApplication,
        });
      })
      : await db.linkAuthProvider(userId, identity.authProvider || providerName, providerUserId, profile || {});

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

  /**
   * Unlink an authentication provider from an account.
   * @param {string} providerName
   * @param {number|string} userId
   * @param {object} db
   * @param {string|null} [providerUserId]
   * @returns {Promise<object>}
   */
  async unlinkProvider(providerName, userId, db, providerUserId = null, req = null, { githubPurpose = 'application' } = {}) {
    return runUnlink(String(userId), () =>
      this._unlinkProvider(providerName, userId, db, providerUserId, req, githubPurpose));
  }

  async _unlinkProvider(providerName, userId, db, providerUserId, req, githubPurpose) {
    if (!db || typeof db.unlinkAuthProvider !== 'function') {
      throw new Error('Database adapter does not support unlinking auth providers');
    }
    if (providerName === 'github') {
      const user = await db.getUserById(userId);
      const entries = (await db.getUserAuthProviders(userId)).filter(p => p.provider === 'github'
        && (providerUserId == null || String(p.providerUserId) === String(providerUserId)));
      for (const entry of entries) {
        const actor = entry.providerUserId;
        const existing = entry.providerProfile || {};
        const login = githubLoginAssociation(existing, user, actor);
        const application = githubApplicationAssociation(existing);
        if (githubPurpose === 'login' && !login || githubPurpose === 'application' && !application) continue;
        if (githubPurpose === 'login') {
          if (githubPrimary(user, actor)) {
            throw Object.assign(new Error('アカウントの基本ログイン方法はこの画面から解除できません。'), { status: 400 });
          }
          await this._assertCanRemoveProvider('github', userId, db, actor, req);
        }
        const keepLogin = githubPurpose !== 'login' && login;
        const keepApp = githubPurpose !== 'application' && application;
        if (keepLogin || keepApp) {
          await db.linkAuthProvider(userId, 'github', actor, {
            ...existing, githubLogin: keepLogin, githubApplication: keepApp,
          });
        } else {
          await db.unlinkAuthProvider(userId, 'github', actor);
        }
      }
      return { success: true };
    }
    if (!await this._assertCanRemoveProvider(providerName, userId, db, providerUserId, req)) {
      return { success: true, deleted: false };
    }
    return db.unlinkAuthProvider(userId, providerName, providerUserId);
  }

  async _assertCanRemoveProvider(providerName, userId, db, providerUserId, req) {
    // アカウントを作成できる認証方法は最低1つ残す。
    // 作成できる方法のアイデンティティが外れると、同じアイデンティティで
    // アカウントを作り直せてしまうため。
    const linked = await this.getLinkedProviders(userId, db, req);
    const targetName = String(providerName).toLowerCase();
    const isTarget = (p) => String(p.provider).toLowerCase() === targetName
      && (providerUserId == null
        || String(p.providerUserId).toLowerCase() === String(providerUserId).toLowerCase());
    const removed = linked.filter(isTarget);
    // 一致しない削除要求は、旧方式の Scratch ID も変更しない。
    if (removed.length === 0) return false;
    const remaining = linked.filter((p) => !isTarget(p));
    if (removed.some((p) => p.canCreateAccount)
      && !remaining.some((p) => p.canCreateAccount)) {
      const err = new Error('アカウントを作成できる認証方法を最低1つ残してください。');
      err.status = 400;
      err.code = 'cannot_unlink_last_signup_provider';
      throw err;
    }

    if (removed.some((p) => p.canSignIn) && !remaining.some((p) => p.canSignIn)) {
      const err = new Error('利用できるログイン方法を最低1つ残してください。');
      err.status = 400;
      err.code = 'cannot_unlink_last_provider';
      throw err;
    }

    return true;
  }
}

module.exports = AuthService;
