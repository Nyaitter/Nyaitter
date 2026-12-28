'use strict';

const config = require('../config');
const { getAuthenticatedPrincipal } = require('./auth');

// 閲覧制限中でもゲストが読める公開 GET。ポスト詳細・プロフィール・埋め込みの表示に必要なものだけを並べる。
const GUEST_READ_POST_DETAIL = /^\/posts\/\d+(?:\/(?:thread|replies|related|activity|quotes|reposts|likes))?$/;
const GUEST_READ_MEDIA = /^\/uploads\/(?:file|preview|download)$/;
const GUEST_READ_USER_SECTION = /^\/(?:posts|pin|counts|media|groups|is-lock|likes|stars|followers|following|friends|icon)$/;
const GUEST_READ_USER_ID = /^(?:\d+|@?[\x21-\x7E]{1,64})$/;
const RESERVED_USER_SEGMENTS = new Set(['search', 'recommended', 'logs', 'me', 'presence']);

function requestQuery(req) {
  const rawUrl = String(req.originalUrl || req.url || '');
  const queryIndex = rawUrl.indexOf('?');
  return new URLSearchParams(queryIndex >= 0 ? rawUrl.slice(queryIndex + 1) : '');
}

// API の接頭辞（/server や /api の別名）を外した、ルートからのパスに揃える。
function normalizedRequestPath(req) {
  let path = String(req.originalUrl || req.url || '').split('?', 1)[0];
  const prefix = String(config.server.apiEndpoint || '/').replace(/\/+$/, '');
  if (prefix && prefix !== '/') {
    if (path === prefix) path = '/';
    else if (path.startsWith(`${prefix}/`)) path = path.slice(prefix.length);
  }
  if (path === '/api') path = '/';
  else if (path.startsWith('/api/')) path = path.slice(4);
  return path.replace(/\/+$/, '') || '/';
}

function isGuestReadableUserPath(path, query) {
  if (path === '/users') return query.has('ids');
  const match = /^\/users\/([^/]+)(\/[^/]+)?$/.exec(path);
  if (!match) return false;
  const segment = match[1];
  const section = match[2] || '';
  if (!GUEST_READ_USER_ID.test(segment)) return false;
  if (!segment.startsWith('@') && RESERVED_USER_SEGMENTS.has(segment.toLowerCase())) return false;
  return section === '' || GUEST_READ_USER_SECTION.test(section);
}

function isGuestReadablePath(req) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  const path = normalizedRequestPath(req);
  if (GUEST_READ_POST_DETAIL.test(path) || GUEST_READ_MEDIA.test(path) || path === '/oembed') return true;
  const query = requestQuery(req);
  if (path === '/posts/page') {
    return String(query.get('mode') || '') === 'profile'
      && (query.has('user_id') || query.has('userId'));
  }
  if (path === '/url-cards') return query.has('url');
  return isGuestReadableUserPath(path, query);
}

function denyGuestBrowsing(res) {
  res.set('Cache-Control', 'private, no-store');
  return res.status(401).json({ error: 'Login required', code: 'GUEST_BROWSING_DISABLED' });
}

async function requireSignedInForBrowsing(req, res, next) {
  if (!config.server.guestBrowsingDisabled) return next();
  if (isGuestReadablePath(req)) return next();

  res.vary('Cookie');
  res.vary('Authorization');
  res.vary('X-Api-Key');
  res.set('Cache-Control', 'private, no-store');
  try {
    if (!await getAuthenticatedPrincipal(req)) return denyGuestBrowsing(res);
  } catch (error) {
    return next(error);
  }
  return next();
}

function requireSignedInForBrowsingGet(req, res, next) {
  return req.method === 'GET' || req.method === 'HEAD'
    ? requireSignedInForBrowsing(req, res, next)
    : next();
}

module.exports = { denyGuestBrowsing, requireSignedInForBrowsing, requireSignedInForBrowsingGet };
