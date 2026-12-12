'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { AttenClient } = require('../../../nap_modules/nyaxlab/atten.js/index.js');

const DEFAULT_STATE_FILE = path.resolve(__dirname, '../../data/atten-tokens.json');

class AttenDmService {
  constructor({ config = {}, stateFile, clientFactory } = {}) {
    this.config = config;
    this._stateFile = stateFile || process.env.ATTEN_TOKEN_STATE_FILE || DEFAULT_STATE_FILE;
    this._clientFactory = clientFactory || ((options) => new AttenClient(options));
    this._client = null;
    this._clientKey = null;
    this._clientInitialTokens = null;
  }

  _methodConfig() {
    return this.config?.auth?.methods?.atten || {};
  }

  _loadSavedTokens() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this._stateFile, 'utf8'));
      if (!parsed || typeof parsed !== 'object') return null;
      const accessToken = String(parsed.accessToken || '').trim();
      if (!accessToken) return null;
      const refreshToken = String(parsed.refreshToken || '').trim();
      return { accessToken, refreshToken: refreshToken || null };
    } catch {
      return null;
    }
  }

  _effectiveTokens() {
    const method = this._methodConfig();
    const saved = this._loadSavedTokens();
    return {
      accessToken: (saved && saved.accessToken) || String(method.accessToken || '').trim(),
      refreshToken: (saved && saved.refreshToken)
        || String(method.refreshToken || '').trim() || null,
    };
  }

  isConfigured() {
    return Boolean(this._effectiveTokens().accessToken);
  }

  _saveTokens(accessToken, refreshToken) {
    try {
      const dir = path.dirname(this._stateFile);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const tmpFile = `${this._stateFile}.tmp-${process.pid}`;
      fs.writeFileSync(tmpFile, JSON.stringify({ accessToken, refreshToken: refreshToken || null }), { encoding: 'utf8', mode: 0o600 });
      fs.chmodSync(tmpFile, 0o600);
      fs.renameSync(tmpFile, this._stateFile);
      fs.chmodSync(this._stateFile, 0o600);
    } catch (err) {
      console.error('[auth:atten] トークンの保存に失敗しました:', err.code || err.message);
    }
  }

  _persistClientTokens(client) {
    if (!client) return;
    const accessToken = String(client.accessToken || '').trim();
    if (!accessToken) return;
    const refreshToken = String(client.refreshToken || '').trim() || null;
    const initial = this._clientInitialTokens;
    if (initial && initial.accessToken === accessToken && initial.refreshToken === refreshToken) return;
    const saved = this._loadSavedTokens();
    if (saved && saved.accessToken === accessToken && saved.refreshToken === refreshToken) return;
    this._saveTokens(accessToken, refreshToken);
  }

  _getClient() {
    const method = this._methodConfig();
    const tokens = this._effectiveTokens();
    const options = {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken || undefined,
      apiBaseUrl: String(method.apiBaseUrl || '').trim() || undefined,
      scratchName: String(method.serviceUsername || '').trim() || undefined,
      actingUserId: method.actingUserId || undefined,
    };
    const key = JSON.stringify(options);
    if (!this._client || this._clientKey !== key) {
      const client = this._clientFactory(options);
      const refreshSession = client.refreshSession.bind(client);
      client.refreshSession = async (...args) => {
        const ok = await refreshSession(...args);
        if (ok) this._persistClientTokens(client);
        return ok;
      };
      this._client = client;
      this._clientKey = key;
      this._clientInitialTokens = { accessToken: tokens.accessToken, refreshToken: tokens.refreshToken };
    }
    return this._client;
  }

  async getDisplayName(attenId) {
    if (!this.isConfigured()) return null;
    const username = String(attenId || '').trim().replace(/^@+/, '');
    try {
      const client = this._getClient();
      const user = await client.getUser(username);
      this._persistClientTokens(client);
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
      this._persistClientTokens(client);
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
