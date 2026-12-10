'use strict';

// セッション管理: GET/PUT/DELETE /session, /session/users, /session/actor, /session/push
const sessionMethods = {
  async getSession() {
    return this.request('/session');
  },

  async deleteSession() {
    return this.request('/session', { method: 'DELETE' });
  },

  async getSessionUsers() {
    return this.request('/session/users');
  },

  // アカウントをセッションへ追加する。payload は公式クライアントがそのまま渡す検証情報。
  async addSessionUser(payload) {
    return this.request('/session/users', { method: 'POST', body: payload });
  },

  async removeSessionUser(username) {
    return this.request(`/session/users/${encodeURIComponent(String(username).trim())}`, {
      method: 'DELETE',
    });
  },

  async updateSessionUser(userId, options = {}) {
    const body = {};
    if (options.pushEnabled !== undefined) body.push_enabled = options.pushEnabled;
    return this.request(`/session/users/${encodeURIComponent(userId)}`, {
      method: 'PATCH',
      body,
    });
  },

  async setActor(userId) {
    const data = await this.request('/session/actor', {
      method: 'PUT',
      body: { user_id: userId },
    });
    this.actingUserId = String(userId);
    return data;
  },

  async clearActor() {
    const data = await this.request('/session/actor', { method: 'DELETE' });
    this.actingUserId = null;
    return data;
  },

  async sudoActor(token) {
    return this.request('/session/actor/sudo', { method: 'POST', body: { token } });
  },

  async getPushSubscription() {
    return this.request('/session/push');
  },

  async subscribePush(subscription) {
    return this.request('/session/push', {
      method: 'POST',
      body: {
        endpoint: subscription.endpoint,
        p256dh: subscription.p256dh,
        auth: subscription.auth,
      },
    });
  },

  async unsubscribePush() {
    return this.request('/session/push', { method: 'DELETE' });
  },

  async getPushPublicKey() {
    return this.request('/push-public-key');
  },
};

module.exports = { sessionMethods };
