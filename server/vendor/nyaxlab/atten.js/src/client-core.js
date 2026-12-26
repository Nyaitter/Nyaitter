'use strict';

const { AttenApiError } = require('./errors');

const DEFAULT_API_BASE_URL = 'https://api.atten.win';
const DEFAULT_WEB_ORIGIN = 'https://atten.win';
const MAX_RETRIES = 2;
const RATE_LIMIT_MAX_WAIT_MS = 5000;
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
// x-acting-user-id が無くても呼べる経路 (公式クライアントでも認証必須エラーから除外されている)
const ACTING_EXEMPT_PATHS = ['/csrf-token', '/session/users', '/session/refresh'];

function parseErrorBody(body) {
  if (body && typeof body === 'object') {
    return {
      code: typeof body.code === 'string' ? body.code : 'unknown_error',
      details: body.details && typeof body.details === 'object' ? body.details : {},
      meta: body.meta && typeof body.meta === 'object' ? body.meta : {},
    };
  }
  return { code: 'unknown_error', details: {}, meta: {} };
}

function parsePage(page) {
  if (!page || typeof page !== 'object') return undefined;
  return {
    limit: page.limit ?? 20,
    order: page.order ?? 'desc',
    cursor: page.cursor == null ? null : String(page.cursor),
    next: page.next == null ? null : String(page.next),
    refreshCursor: page.refresh_cursor ?? null,
    back: page.back == null ? null : String(page.back),
    hasMore: page.has_more ?? false,
    cursorRefreshed: page.cursor_refreshed ?? false,
  };
}

function extractSetCookies(headers) {
  if (!headers) return [];
  if (typeof headers.getSetCookie === 'function') return headers.getSetCookie();
  const single = typeof headers.get === 'function' ? headers.get('set-cookie') : null;
  return single ? [single] : [];
}

function cookieValueFrom(setCookies, name) {
  for (const raw of setCookies) {
    const match = new RegExp(`(?:^|,\\s*)${name}=([^;]*)`).exec(raw);
    if (match) {
      try {
        return decodeURIComponent(match[1]);
      } catch {
        return match[1];
      }
    }
  }
  return null;
}

class AttenClientCore {
  /**
   * @param {object} options
   * @param {string} options.accessToken - production_access_token の値
   * @param {string} [options.refreshToken] - production_refresh_token の値
   * @param {string} [options.apiBaseUrl] - 既定 https://api.atten.win
   * @param {string} [options.scratchName] - 操作ユーザーを解決する scratch_name
   * @param {string|number} [options.actingUserId] - 操作ユーザーの ID (指定時は解決を省略)
   * @param {string} [options.clientId] - X-Client-Id ヘッダー (既定 atten-web)
   * @param {number} [options.timeoutMs] - 既定 10000
   * @param {Function} [options.fetch] - fetch 実装 (テスト用)
   */
  constructor(options = {}) {
    if (!options.accessToken) {
      throw new Error('accessToken (production_access_token) is required');
    }
    this.accessToken = String(options.accessToken);
    this.refreshToken = options.refreshToken ? String(options.refreshToken) : null;
    this.apiBaseUrl = String(options.apiBaseUrl || DEFAULT_API_BASE_URL).replace(/\/+$/, '');
    this.webOrigin = String(options.webOrigin || DEFAULT_WEB_ORIGIN).replace(/\/+$/, '');
    this.scratchName = options.scratchName || null;
    this.actingUserId = options.actingUserId != null ? String(options.actingUserId) : null;
    this.clientId = options.clientId || 'atten-web';
    this.timeoutMs = options.timeoutMs ?? 10000;
    this.userAgent = options.userAgent || 'atten-sdk';
    this._fetch = options.fetch || globalThis.fetch;
    if (typeof this._fetch !== 'function') {
      throw new Error('fetch is not available; use Node.js >= 18 or pass options.fetch');
    }
    this._csrfToken = null;
    this._csrfTokenRequest = null;
    this._refreshSessionRequest = null;
    this._actingUserRequest = null;
  }

  // ===================================
  // 低レベルリクエスト
  // ===================================

  async request(path, options = {}) {
    const result = await this._requestWithRetry(path, options, 0);
    return result.data;
  }

  async requestWithMeta(path, options = {}) {
    return this._requestWithRetry(path, options, 0);
  }

  async _requestWithRetry(path, options, attempt) {
    try {
      return await this._executeRequest(path, options);
    } catch (error) {
      if (attempt >= MAX_RETRIES || !(error instanceof AttenApiError)) throw error;
      const handled = await this._handleRetryableError(error);
      if (!handled) throw error;
      return this._requestWithRetry(path, options, attempt + 1);
    }
  }

  async _handleRetryableError(error) {
    if (error.code === 'invalid_access_token') {
      return this.refreshSession();
    }
    if (error.code === 'csrf_validation_failed') {
      const token = await this._resolveCsrfToken({ forceRefresh: true });
      return token !== null;
    }
    if (error.code === 'acting_user_mismatch') {
      // 公式クライアントはサーバーが示すユーザーへ切り替えて再読み込みする。
      // SDK ではキャッシュだけ更新し、呼び出し側が再試行できるようエラーはそのまま返す。
      const serverUserId = error.details && error.details.server_user_id;
      if (serverUserId != null && String(serverUserId) !== this.actingUserId) {
        this.actingUserId = String(serverUserId);
      }
      return false;
    }
    if (error.status === 429) {
      const retryAfter = error.headers ? error.headers.get('Retry-After') : null;
      const waitMs = retryAfter == null ? null : parseInt(retryAfter, 10) * 1000;
      if (waitMs == null || Number.isNaN(waitMs) || waitMs < 0 || waitMs > RATE_LIMIT_MAX_WAIT_MS) {
        return false;
      }
      await new Promise((resolve) => setTimeout(resolve, waitMs));
      return true;
    }
    return false;
  }

  async _executeRequest(path, options = {}) {
    const method = String(options.method || 'GET').toUpperCase();
    const skipSecurityHeaders = Boolean(options.skipSecurityHeaders);
    const headers = new Headers(options.headers || {});
    headers.set('Accept', 'application/json');
    headers.set('Origin', this.webOrigin);
    headers.set('Referer', `${this.webOrigin}/`);
    headers.set('User-Agent', this.userAgent);

    if (!skipSecurityHeaders) {
      headers.set('X-Client-Id', this.clientId);
      const actingUserId = await this._ensureActingUserId(path);
      if (actingUserId) headers.set('X-Acting-User-Id', actingUserId);
      if (!SAFE_METHODS.has(method)) {
        const csrfToken = await this._resolveCsrfToken();
        if (csrfToken) headers.set('X-CSRF-Token', csrfToken);
      }
    }

    let body = options.body;
    const isFormData = typeof FormData !== 'undefined' && body instanceof FormData;
    if (body != null && typeof body === 'object' && !isFormData) {
      headers.set('Content-Type', 'application/json');
      body = JSON.stringify(body);
    }

    headers.set('Cookie', this._buildCookieHeader(path));

    const query = this._buildQuery(options.query, options.cursor);
    const url = `${this.apiBaseUrl}${path}${query ? `?${query}` : ''}`;

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? this.timeoutMs);
    let res;
    try {
      res = await this._fetch(url, {
        method,
        headers,
        body: body ?? undefined,
        signal: options.signal || controller.signal,
      });
    } finally {
      clearTimeout(timeout);
    }

    this._absorbSetCookies(res.headers);

    let parsedBody = null;
    if (res.status !== 204) {
      const contentType = res.headers.get('Content-Type') || '';
      if (contentType.includes('application/json')) {
        parsedBody = await res.json().catch(() => null);
      } else {
        const text = await res.text().catch(() => '');
        parsedBody = text || null;
      }
    }

    if (!res.ok) {
      const error = new AttenApiError(res.status, res.statusText, parsedBody, parseErrorBody(parsedBody));
      error.headers = res.headers;
      if (error.code === 'acting_user_mismatch' && typeof parsedBody === 'string') {
        const match = /"server_user_id"\s*:\s*(?:"(\d+)"|(\d+))/.exec(parsedBody);
        const serverUserId = match && (match[1] ?? match[2]);
        if (serverUserId) error.details.server_user_id = serverUserId;
      }
      throw error;
    }

    if (parsedBody && typeof parsedBody === 'object' && ('data' in parsedBody || 'page' in parsedBody)) {
      return {
        data: 'data' in parsedBody ? parsedBody.data : parsedBody,
        meta: parsedBody.meta || {},
        page: parsePage(parsedBody.page),
        headers: res.headers,
      };
    }
    return { data: parsedBody, meta: {}, page: undefined, headers: res.headers };
  }

  _buildCookieHeader(path) {
    const parts = [`production_access_token=${this.accessToken}`];
    // production_refresh_token は Path=/session/refresh で発行されるため、その経路にだけ同乗させる
    if (path === '/session/refresh' && this.refreshToken) {
      parts.push(`production_refresh_token=${this.refreshToken}`);
    }
    // csrftoken は double-submit 方式のため、解決後は全経路で Cookie にも同乗させる
    if (this._csrfToken) {
      parts.push(`csrftoken=${this._csrfToken}`);
    }
    return parts.join('; ');
  }

  _absorbSetCookies(headers) {
    const setCookies = extractSetCookies(headers);
    if (!setCookies.length) return;
    const csrf = cookieValueFrom(setCookies, 'csrftoken');
    if (csrf) this._csrfToken = csrf;
    const access = cookieValueFrom(setCookies, 'production_access_token');
    if (access) this.accessToken = access;
    const refresh = cookieValueFrom(setCookies, 'production_refresh_token');
    if (refresh) this.refreshToken = refresh;
  }

  _buildQuery(query, cursor) {
    const params = new URLSearchParams();
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (Array.isArray(value)) {
          for (const item of value) params.append(key, String(item));
        } else if (value != null) {
          params.set(key, String(value));
        }
      }
    }
    if (cursor) {
      params.set('order', cursor.order || 'desc');
      if (typeof cursor.limit === 'number') params.set('limit', String(cursor.limit));
      if (typeof cursor.cursor === 'number') params.set('cursor', String(cursor.cursor));
      else if (typeof cursor.cursor === 'string' && cursor.cursor.trim().length > 0) {
        params.set('cursor', cursor.cursor.trim());
      }
    }
    const text = params.toString();
    return text || null;
  }

  async _resolveCsrfToken({ forceRefresh = false } = {}) {
    if (!forceRefresh && this._csrfToken) return this._csrfToken;
    if (this._csrfTokenRequest) return this._csrfTokenRequest;
    this._csrfTokenRequest = (async () => {
      try {
        await this._executeRequest('/csrf-token', { method: 'GET', skipSecurityHeaders: true });
        return this._csrfToken || null;
      } catch {
        return null;
      }
    })();
    try {
      return await this._csrfTokenRequest;
    } finally {
      this._csrfTokenRequest = null;
    }
  }

  /**
   * セッションをリフレッシュし、新しいトークンへ差し替える。成功したら true。
   */
  async refreshSession() {
    if (this._refreshSessionRequest) return this._refreshSessionRequest;
    this._refreshSessionRequest = (async () => {
      if (!this.refreshToken) return false;
      try {
        await this._executeRequest('/session/refresh', { method: 'POST', body: null });
        return true;
      } catch {
        // 公式クライアントはリフレッシュ失敗時に操作ユーザーのキャッシュを破棄する
        this.actingUserId = null;
        return false;
      }
    })();
    try {
      return await this._refreshSessionRequest;
    } finally {
      this._refreshSessionRequest = null;
    }
  }

  async _ensureActingUserId(path) {
    if (this.actingUserId) return this.actingUserId;
    if (ACTING_EXEMPT_PATHS.some((exempt) => path === exempt || path.startsWith(`${exempt}?`))) {
      return null;
    }
    if (this._actingUserRequest) return this._actingUserRequest;
    this._actingUserRequest = (async () => {
      try {
        const users = await this.getSessionUsers();
        if (!Array.isArray(users) || users.length === 0) return null;
        const matched = this.scratchName
          ? users.find((entry) => entry && entry.user && entry.user.scratch_name === this.scratchName)
          : null;
        const chosen = matched || users[0];
        const userId = chosen && (chosen.user_id ?? (chosen.user && chosen.user.id));
        if (userId != null) this.actingUserId = String(userId);
        return this.actingUserId;
      } catch {
        return null;
      }
    })();
    try {
      return await this._actingUserRequest;
    } finally {
      this._actingUserRequest = null;
    }
  }

  _pageOptions(options = {}) {
    const cursor = {};
    if (options.cursor !== undefined) cursor.cursor = options.cursor;
    if (options.limit !== undefined) cursor.limit = options.limit;
    if (options.order !== undefined) cursor.order = options.order;
    return Object.keys(cursor).length ? cursor : undefined;
  }

  async _list(path, options = {}) {
    const result = await this._requestWithRetry(
      path,
      { method: 'GET', query: options.query, cursor: this._pageOptions(options) },
      0,
    );
    return { items: result.data, page: result.page };
  }

}

module.exports = { AttenClientCore };
