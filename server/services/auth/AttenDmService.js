'use strict';

const { AttenClient } = require('../../../nap_modules/nyaxlab/atten.js/index.js');

class AttenDmService {
  constructor({ config = {} } = {}) {
    this.config = config;
    this._client = null;
    this._clientKey = null;
  }

  _methodConfig() {
    return this.config?.auth?.methods?.atten || {};
  }

  isConfigured() {
    return Boolean(String(this._methodConfig().accessToken || '').trim());
  }

  _getClient() {
    const method = this._methodConfig();
    const options = {
      accessToken: String(method.accessToken || '').trim(),
      refreshToken: String(method.refreshToken || '').trim() || undefined,
      apiBaseUrl: String(method.apiBaseUrl || '').trim() || undefined,
      scratchName: String(method.serviceUsername || '').trim() || undefined,
      actingUserId: method.actingUserId || undefined,
    };
    const key = JSON.stringify(options);
    if (!this._client || this._clientKey !== key) {
      this._client = new AttenClient(options);
      this._clientKey = key;
    }
    return this._client;
  }

  async getDisplayName(attenId) {
    if (!this.isConfigured()) return null;
    const username = String(attenId || '').trim().replace(/^@+/, '');
    try {
      const user = await this._getClient().getUser(username);
      const displayName = String(user?.display_name || user?.user?.display_name || '').trim();
      return displayName || null;
    } catch (err) {
      console.error('[auth:atten] 表示名の取得エラー:', err.status || '', err.code || err.message);
      return null;
    }
  }

  async sendDirectMessage(attenId, text) {
    return this.sendDirectMessages(attenId, [text]);
  }

  async sendDirectMessages(attenId, texts) {
    if (!this.isConfigured()) {
      const err = new Error('Attenへの認証コード送信が設定されていません。');
      err.status = 503;
      err.code = 'atten_transport_not_configured';
      throw err;
    }

    const username = String(attenId || '').trim().replace(/^@+/, '');
    try {
      const client = this._getClient();
      const chat = await client.getOrCreateDirectChat(username);
      const channelId = chat && chat.id;
      if (channelId == null) {
        throw new Error('direct chat response did not include a channel id');
      }
      for (const text of texts) {
        await client.sendMessage(channelId, String(text));
      }
    } catch (err) {
      console.error('[auth:atten] 送信エラー:', err.status || '', err.code || err.message);
      if (err.status === 404) {
        const notFound = new Error('Attenのユーザーが見つかりませんでした。IDを確認してください。');
        notFound.status = 400;
        throw notFound;
      }
      if (err.status === 403) {
        const forbidden = new Error('このAttenユーザーにはDMを送信できませんでした。');
        forbidden.status = 400;
        throw forbidden;
      }
      throw new Error('認証コードの送信に失敗しました。しばらく待ってから再度お試しください。');
    }
    return true;
  }
}

module.exports = AttenDmService;
