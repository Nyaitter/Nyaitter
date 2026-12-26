'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { AttenClient } = require('../../../nap_modules/nyaxlab/atten.js/index.js');

const DEFAULT_STATE_FILE = path.resolve(__dirname, '../../data/atten-tokens.json');
const AUTO_REFRESH_INTERVAL_MS = 5 * 24 * 60 * 60 * 1000;

let autoRefreshOwner = null;

class AttenDmService {
  constructor({ config = {}, stateFile, clientFactory, refreshIntervalMs } = {}) {
    this.config = config;
    this._stateFile = stateFile || process.env.ATTEN_TOKEN_STATE_FILE || DEFAULT_STATE_FILE;
    this._clientFactory = clientFactory || ((options) => new AttenClient(options));
    this._client = null;
    this._clientKey = null;
    this._clientInitialTokens = null;
    this._refreshIntervalMs = Number(refreshIntervalMs) > 0 ? Number(refreshIntervalMs) : AUTO_REFRESH_INTERVAL_MS;
    this._autoRefreshTimer = null;
    this._autoRefreshAwaitingConfig = false;
    this._refreshing = null;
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
      const updatedAt = Number(parsed.updatedAt);
      return {
        accessToken,
        refreshToken: refreshToken || null,
        updatedAt: Number.isFinite(updatedAt) ? updatedAt : null,
      };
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
      savedUpdatedAt: (saved && saved.updatedAt) || null,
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
      fs.writeFileSync(tmpFile, JSON.stringify({ accessToken, refreshToken: refreshToken || null, updatedAt: Date.now() }), { encoding: 'utf8', mode: 0o600 });
      fs.chmodSync(tmpFile, 0o600);
      fs.renameSync(tmpFile, this._stateFile);
      fs.chmodSync(this._stateFile, 0o600);
      return true;
    } catch (err) {
      console.error('[auth:atten] トークンの保存に失敗しました:', err.code || err.message);
      return false;
    }
  }

  _persistClientTokens(client) {
    if (!client) return false;
    const accessToken = String(client.accessToken || '').trim();
    if (!accessToken) return false;
    const refreshToken = String(client.refreshToken || '').trim() || null;
    const initial = this._clientInitialTokens;
    if (initial && initial.accessToken === accessToken && initial.refreshToken === refreshToken) return true;
    const saved = this._loadSavedTokens();
    if (saved && saved.accessToken === accessToken && saved.refreshToken === refreshToken) {
      this._clientInitialTokens = { accessToken, refreshToken };
      return true;
    }
    if (saved && initial && (saved.accessToken !== initial.accessToken || saved.refreshToken !== initial.refreshToken)) {
      return false;
    }
    const ok = this._saveTokens(accessToken, refreshToken);
    if (ok) this._clientInitialTokens = { accessToken, refreshToken };
    return ok;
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

  async _refreshOnce() {
    if (this._refreshing) return this._refreshing;
    this._refreshing = (async () => {
      try {
        const tokens = this._effectiveTokens();
        if (!tokens.accessToken || !tokens.refreshToken) return false;
        const client = this._getClient();
        const before = {
          accessToken: String(client.accessToken || '').trim(),
          refreshToken: String(client.refreshToken || '').trim() || null,
        };
        let ok = false;
        try {
          ok = await client.refreshSession();
        } catch (err) {
          console.error('[auth:atten] トークンの自動リフレッシュに失敗しました:', err.code || err.message);
        }
        if (!ok) {
          this._client = null;
          this._clientKey = null;
          return false;
        }
        const after = {
          accessToken: String(client.accessToken || '').trim(),
          refreshToken: String(client.refreshToken || '').trim() || null,
        };
        if (after.accessToken === before.accessToken && after.refreshToken === before.refreshToken) return true;
        if (!this._persistClientTokens(client)) {
          this._client = null;
          this._clientKey = null;
          console.error('[auth:atten] トークンの自動リフレッシュ後に保存しませんでした。');
          return false;
        }
        const reloaded = this._loadSavedTokens();
        if (!reloaded || reloaded.accessToken !== after.accessToken || reloaded.refreshToken !== after.refreshToken) {
          console.error('[auth:atten] トークンの自動リフレッシュ後に読み戻しが一致しません。');
          return false;
        }
        return true;
      } catch (err) {
        console.error('[auth:atten] トークンの自動リフレッシュに失敗しました:', err.code || err.message);
        return false;
      } finally {
        this._refreshing = null;
      }
    })();
    return this._refreshing;
  }

  _scheduleAutoRefresh(delayMs) {
    const timer = setTimeout(() => {
      this._autoRefreshTimer = null;
      void this._refreshOnce().finally(() => {
        if (autoRefreshOwner === this) this._scheduleAutoRefresh(this._refreshIntervalMs);
      });
    }, delayMs);
    if (timer.unref) timer.unref();
    this._autoRefreshTimer = timer;
  }

  setConfig(config) {
    this.config = config || {};
    if (autoRefreshOwner !== this) {
      this.startAutoRefresh();
      return;
    }
    if (!this._autoRefreshAwaitingConfig) return;
    const tokens = this._effectiveTokens();
    if (!tokens.accessToken || !tokens.refreshToken) return;
    if (this._autoRefreshTimer) {
      clearTimeout(this._autoRefreshTimer);
      this._autoRefreshTimer = null;
    }
    this._armAutoRefresh();
  }

  startAutoRefresh() {
    if (this._autoRefreshTimer || (autoRefreshOwner && autoRefreshOwner !== this)) return false;
    autoRefreshOwner = this;
    this._armAutoRefresh();
    return true;
  }

  _armAutoRefresh() {
    const tokens = this._effectiveTokens();
    let delayMs = this._refreshIntervalMs;
    if (tokens.accessToken && tokens.refreshToken) {
      this._autoRefreshAwaitingConfig = false;
      const ageMs = tokens.savedUpdatedAt ? Date.now() - tokens.savedUpdatedAt : Infinity;
      if (ageMs >= this._refreshIntervalMs) {
        void this._refreshOnce();
      } else if (tokens.savedUpdatedAt) {
        delayMs = this._refreshIntervalMs - ageMs;
      }
    } else {
      this._autoRefreshAwaitingConfig = true;
    }
    this._scheduleAutoRefresh(delayMs);
  }

  stopAutoRefresh() {
    if (this._autoRefreshTimer) {
      clearTimeout(this._autoRefreshTimer);
      this._autoRefreshTimer = null;
    }
    if (autoRefreshOwner === this) autoRefreshOwner = null;
    return true;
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
