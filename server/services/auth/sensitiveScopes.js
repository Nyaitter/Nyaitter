'use strict';

const LOGIN_REQUEST = 'login-methods:request';
const SENSITIVE_WARNING = 'センシティブな権限が要求されています!このアプリケーションの発行元が信頼できない場合はキャンセルしてください!!';

function isLinkProvider(name) {
  const provider = require('./AuthProviderRegistry').defaultRegistry.getProvider(name);
  if (!provider || provider.name !== name) return false;
  return ['email', 'scratch', 'passkey', 'whatsapp', 'atten'].includes(name) ||
    provider instanceof require('./providers/OAuth2ProviderBase');
}

function denyConfirmation() {
  throw Object.assign(new Error('センシティブな権限は、内容を確認してから個別に許可してください。'), {
    status: 403, code: 'sensitive_scope_confirmation_required',
  });
}

function requireConfirmation(confirmed) {
  if (!Array.isArray(confirmed) || confirmed.length !== 1 || confirmed[0] !== LOGIN_REQUEST) denyConfirmation();
}

// 表示名や戻り先をアプリ自身に決めさせず、登録済みの HTTPS 発行元に固定する。
function registeredPublisher(config, appId, hash, redirectUri = null) {
  const clients = config.auth?.nyaitterAuth?.registeredClients;
  const app = Array.isArray(clients) && clients.find(c => (c?.appId || c?.app_id) === appId);
  if (!app || (app.apiTokenHash || app.api_token_hash) !== hash || !app.name?.trim()) return null;
  const redirects = app.redirectUris || app.redirect_uris;
  if (!Array.isArray(redirects) || !redirects.length || (redirectUri != null && !redirects.includes(redirectUri))) return null;
  try {
    const urls = redirects.map(uri => new URL(uri));
    const publisher = urls[0].origin;
    if (urls.some(url => url.protocol !== 'https:' || url.username || url.password || url.origin !== publisher)) return null;
    return { publisher, name: app.name, icon: app.iconUrl || app.icon_url || null };
  } catch {
    return null;
  }
}

module.exports = { isLinkProvider, LOGIN_REQUEST, SENSITIVE_WARNING, registeredPublisher, requireConfirmation, denyConfirmation };
