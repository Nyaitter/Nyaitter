'use strict';

const OAuth2ProviderBase = require('./OAuth2ProviderBase');
const { resolveExistingUser } = require('../RegistrationInvites');
const { githubLoginAssociation } = require('../githubAssociation');
const { readResponseJson } = require('../../../utils/boundedResponse');

class GithubAuthProvider extends OAuth2ProviderBase {
  constructor() {
    super({
      authorizeUrl: 'https://github.com/login/oauth/authorize',
      tokenUrl: 'https://github.com/login/oauth/access_token',
      userinfoUrl: 'https://api.github.com/user',
      scope: 'read:user user:email',
      configKey: 'github',
    });
  }

  get name() {
    return 'github';
  }

  get displayName() {
    return 'GitHub';
  }

  _authorizationScope(context) {
    return context.oauthLinkBinding ? 'read:user' : this.scope;
  }

  async resolveUser(db, authResult, context = {}) {
    const actor = authResult.identity?.externalId;
    const existing = await this._findExistingUser(db, 'github', actor);
    if (existing) {
      const record = typeof db.getAuthProviderRecord === 'function'
        ? await db.getAuthProviderRecord('github', actor) : null;
      if ((record && Number(record.userId) !== Number(existing.id))
        || !githubLoginAssociation(record?.providerProfile, existing, actor)) {
        throw Object.assign(new Error('このGitHubアカウントはログイン方法として追加されていません。'), {
          status: 403, code: 'github_login_not_linked',
        });
      }
      return resolveExistingUser(existing, context);
    }
    if (!this.isSignupAllowed(context.config, context.req)) {
      throw Object.assign(new Error('このGitHubアカウントはログイン方法として追加されていません。'), {
        status: 403, code: 'github_login_not_linked',
      });
    }
    return super.resolveUser(db, authResult, context);
  }

  async _fetchUserInfo(accessToken, idToken, statePayload, config) {
    let user = null;
    try {
      const response = await fetch(this.userinfoUrl, {
        headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(10000),
      });
      if (response.ok) user = await readResponseJson(response, 1024 * 1024).catch(() => null);
    } catch (_) {
      user = null;
    }

    if (!user || !Number.isSafeInteger(user.id) || user.id <= 0 || user.type !== 'User') {
      const err = new Error('認証プロバイダーからユーザー情報を取得できませんでした。');
      err.status = 400;
      err.code = 'oauth_userinfo_failed';
      throw err;
    }

    // 連携ではログイン用メールを取得せず、GitHub が返した本人 ID のみを使う。
    if (statePayload?.l) return { externalId: String(user.id), email: '' };

    // GitHub はメールアドレスを公開設定にしていないと /user に含めないため、
    // 確認済みの主メールを /user/emails から取得する。
    let emails = null;
    try {
      const response = await fetch('https://api.github.com/user/emails', {
        headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(10000),
      });
      if (response.ok) {
        const list = await readResponseJson(response, 1024 * 1024).catch(() => null);
        if (Array.isArray(list)) emails = list;
      }
    } catch (_) {
      emails = null;
    }

    let email = '';
    let emailVerified = false;
    if (emails) {
      const chosen = emails.find((entry) => entry && entry.primary && entry.verified)
        || emails.find((entry) => entry && entry.verified);
      if (chosen && typeof chosen.email === 'string') {
        email = chosen.email.trim();
        emailVerified = true;
      }
    }
    if (!email && typeof user.email === 'string' && user.email.includes('@')) {
      // /user の公開メールは確認済みメールの中から選ばれたものだけが入る。
      email = user.email.trim();
      emailVerified = true;
    }
    if (!email) {
      const err = new Error('認証プロバイダーのアカウントにメールアドレスが設定されていません。');
      err.status = 400;
      err.code = 'oauth_email_required';
      throw err;
    }
    if (!emailVerified) {
      const err = new Error('メールアドレスが未確認のためログインできません。認証プロバイダーで確認を完了してください。');
      err.status = 403;
      err.code = 'oauth_email_unverified';
      throw err;
    }

    return {
      externalId: String(user.id),
      email,
      name: String(user.name || user.login || '').trim(),
      picture: user.avatar_url || null,
      emailVerified,
    };
  }
}

module.exports = GithubAuthProvider;
