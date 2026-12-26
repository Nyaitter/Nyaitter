'use strict';

function enc(value) {
  return encodeURIComponent(String(value).trim());
}

// アカウント: パスキー / Bot / ログイン中セッション / 削除リクエスト / 認証 / その他
const accountMethods = {
  async getStats() {
    return this.request('/stats');
  },

  async listWarns(options = {}) {
    return this._list('/warns', options);
  },

  // パスキー
  async listPasskeys() {
    return this.request('/passkeys');
  },

  async createPasskeyOptions(token) {
    return this.request('/passkeys/options', { method: 'POST', body: { token } });
  },

  async createPasskey({ credential, name, token }) {
    return this.request('/passkeys', { method: 'POST', body: { credential, name, token } });
  },

  async renamePasskey(passkeyId, name) {
    return this.request(`/passkeys/${encodeURIComponent(passkeyId)}`, {
      method: 'PATCH',
      body: { name },
    });
  },

  async deletePasskey(passkeyId) {
    return this.request(`/passkeys/${encodeURIComponent(passkeyId)}`, { method: 'DELETE' });
  },

  // Bot (作成には Atten 側の権限が必要)
  async getBot(username) {
    return this.request(`/users/${enc(username)}/bot`);
  },

  async createBot(username, options = {}) {
    const body = { token: options.token };
    if (options.name) body.name = options.name;
    return this.request(`/users/${enc(username)}/bot`, { method: 'POST', body });
  },

  async deleteBot(username) {
    return this.request(`/users/${enc(username)}/bot`, { method: 'DELETE' });
  },

  // ユーザーのログイン中セッション
  async listUserSessions(username, options = {}) {
    return this._list(`/users/${enc(username)}/sessions`, options);
  },

  async deleteUserSessions(username) {
    return this.request(`/users/${enc(username)}/sessions`, { method: 'DELETE' });
  },

  async deleteUserSession(username, sessionId) {
    return this.request(`/users/${enc(username)}/sessions/${encodeURIComponent(sessionId)}`, {
      method: 'DELETE',
    });
  },

  // アカウント削除リクエスト
  async requestAccountDeletion(token) {
    return this.request('/users/:me/delete-request', {
      method: 'POST',
      body: token ? { token } : undefined,
    });
  },

  async cancelAccountDeletion() {
    return this.request('/users/:me/delete-request', { method: 'DELETE' });
  },

  // ログイン時の認証 (payload は公式クライアントがそのまま渡す検証情報)
  async issueScratchVerification(payload) {
    return this.request('/verify/scratch/issue', { method: 'POST', body: payload });
  },

  async verifyScratch(payload) {
    return this.request('/verify/scratch/verify', { method: 'POST', body: payload });
  },

  async createVerifyPasskeyOptions(payload) {
    return this.request('/verify/passkey/options', { method: 'POST', body: payload });
  },

  async verifyPasskey(payload) {
    return this.request('/verify/passkey/verify', { method: 'POST', body: payload });
  },
};

module.exports = { accountMethods };
