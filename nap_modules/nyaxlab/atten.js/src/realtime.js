'use strict';

const REALTIME_EVENTS = [
  'session.ready',
  'session.actor_changed',
  'session.disconnect',
  'notice.created',
  'chat.message_created',
  'chat.message_deleted',
  'chat.read_updated',
];

const RECONNECT_BASE_MS = 1000;
const RECONNECT_MAX_MS = 30000;
const RECONNECT_MAX_ATTEMPTS = 8;

// Node では同梱の ws パッケージで接続し、Cookie 等のヘッダーを付ける。
// ws の EventEmitter 形式のイベントを、ブラウザ互換の on* 形式へ寄せるアダプタ。
class NodeWsAdapter {
  constructor(WebSocketImpl, url, options) {
    this._handlers = {};
    const socket = new WebSocketImpl(url, options);
    this._socket = socket;
    socket.on('open', () => {
      if (this._handlers.open) this._handlers.open();
    });
    socket.on('message', (data) => {
      if (this._handlers.message) {
        this._handlers.message({ data: typeof data === 'string' ? data : data.toString() });
      }
    });
    socket.on('close', (code, reason) => {
      if (this._handlers.close) {
        this._handlers.close({ code, reason: reason ? reason.toString() : '' });
      }
    });
    socket.on('error', (error) => {
      if (this._handlers.error) this._handlers.error(error);
    });
  }

  set onopen(fn) { this._handlers.open = fn; }
  get onopen() { return this._handlers.open; }
  set onmessage(fn) { this._handlers.message = fn; }
  get onmessage() { return this._handlers.message; }
  set onclose(fn) { this._handlers.close = fn; }
  get onclose() { return this._handlers.close; }
  set onerror(fn) { this._handlers.error = fn; }
  get onerror() { return this._handlers.error; }

  close() {
    this._socket.close();
  }
}

function defaultWebSocketFactory(url, options) {
  try {
    const WebSocketImpl = require('ws');
    return new NodeWsAdapter(WebSocketImpl, url, options);
  } catch {
    return new WebSocket(url);
  }
}

// 公式クライアントと同じイベントを受けるだけの WebSocket 接続。
// 再接続は 1 秒から指数バックオフ (上限 30 秒、最大 8 回)、正常終了 (1000) では再接続しない。
class AttenRealtime {
  /**
   * @param {object} options
   * @param {string} options.url - WebSocket の URL
   * @param {string} [options.cookie] - Cookie ヘッダーの値
   * @param {object} [options.headers] - 接続時に付ける追加ヘッダー
   * @param {Function} [options.webSocketFactory] - WebSocket 実装の差し替え (任意)
   */
  constructor(options = {}) {
    this.url = options.url;
    this.cookie = options.cookie || null;
    this.headers = { ...(options.headers || {}) };
    if (this.cookie) this.headers.Cookie = this.cookie;
    this._factory = options.webSocketFactory || defaultWebSocketFactory;
    this._listeners = new Map();
    this._statusListeners = new Set();
    this.status = 'disconnected';
    this._ws = null;
    this._connectionId = 0;
    this._reconnectAttempts = 0;
    this._reconnectTimer = null;
    this._shouldReconnect = true;
  }

  on(event, listener) {
    if (!this._listeners.has(event)) this._listeners.set(event, new Set());
    this._listeners.get(event).add(listener);
    return () => this._listeners.get(event)?.delete(listener);
  }

  onStatus(listener) {
    this._statusListeners.add(listener);
    return () => this._statusListeners.delete(listener);
  }

  getStatus() {
    return this.status;
  }

  _setStatus(status) {
    this.status = status;
    for (const listener of this._statusListeners) listener(status);
  }

  connect() {
    this._shouldReconnect = true;
    const connectionId = ++this._connectionId;
    this._setStatus('connecting');
    let ws;
    try {
      ws = this._factory(this.url, { headers: this.headers });
    } catch {
      this._ws = null;
      this._setStatus('disconnected');
      if (this._shouldReconnect) this._scheduleReconnect();
      return;
    }
    this._ws = ws;
    ws.onopen = () => {
      if (this._connectionId !== connectionId) return;
      this._reconnectAttempts = 0;
      this._setStatus('connected');
    };
    ws.onmessage = (event) => {
      if (this._connectionId !== connectionId) return;
      this._handleMessage(event);
    };
    ws.onclose = (event) => {
      if (this._connectionId !== connectionId) return;
      this._ws = null;
      this._setStatus('disconnected');
      if (this._shouldReconnect && (!event || event.code !== 1000)) this._scheduleReconnect();
    };
    ws.onerror = () => {};
  }

  _handleMessage(event) {
    let parsed;
    try {
      parsed = JSON.parse(event.data);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object' || typeof parsed.type !== 'string') return;
    const listeners = this._listeners.get(parsed.type);
    if (!listeners) return;
    for (const listener of listeners) listener(parsed.data);
  }

  _scheduleReconnect() {
    if (this._reconnectAttempts >= RECONNECT_MAX_ATTEMPTS) return;
    const delay = Math.min(
      RECONNECT_BASE_MS * 2 ** this._reconnectAttempts,
      RECONNECT_MAX_MS,
    );
    this._reconnectAttempts++;
    this._reconnectTimer = setTimeout(() => this.connect(), delay);
  }

  disconnect() {
    this._connectionId++;
    this._shouldReconnect = false;
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    if (this._ws) {
      try {
        this._ws.close();
      } catch {
        // noop
      }
      this._ws = null;
    }
    this._setStatus('disconnected');
  }
}

module.exports = { AttenRealtime, REALTIME_EVENTS };
