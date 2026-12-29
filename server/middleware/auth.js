'use strict';
const { isOrdinaryUserId } = require('../utils/userIds');


const SessionManager = require('../services/auth/SessionManager');
const BotTokenManager = require('../services/auth/BotTokenManager');
const NyaitterAuthManager = require('../services/auth/NyaitterAuthManager');
const config = require('../config');
const { getRequestProtocol } = require('../utils/nyaitterAddress');

function buildContentSecurityPolicy(advertisingOrigins = config.security?.advertisingOrigins || {}, clientAssetOrigins = config.security?.clientAssetOrigins || []) {
  const sourceList = (name) => (advertisingOrigins[name] || []).join(' ');
  const clientSources = clientAssetOrigins.length ? ` ${clientAssetOrigins.join(' ')}` : '';
  const csp = [
    "default-src 'self'",
    "base-uri 'self'",
    "object-src 'none'",
    "frame-ancestors 'self'",
    "form-action 'self'",
    `script-src 'self' https://cdn.jsdelivr.net https://challenges.cloudflare.com${clientSources}${sourceList('script') ? ` ${sourceList('script')}` : ''}`,
    `frame-src 'self' https://challenges.cloudflare.com https://www.youtube-nocookie.com https://embed.nicovideo.jp https://w.soundcloud.com${sourceList('frame') ? ` ${sourceList('frame')}` : ''}`,
    `style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net https://fonts.googleapis.com${clientSources}`,
    `img-src 'self' data: https:${sourceList('img') ? ` ${sourceList('img')}` : ''}`,
    "media-src 'self' data: blob: https:",
    "font-src 'self' data: https://fonts.gstatic.com",
    `connect-src 'self' https: wss:${sourceList('connect') ? ` ${sourceList('connect')}` : ''}`,
    "worker-src 'self'",
    "manifest-src 'self'",
  ];

  return csp.join('; ');
}

const DEFAULT_CSP = buildContentSecurityPolicy();

const PERMISSIONS_POLICY = 'camera=(self), microphone=(self), display-capture=(self), geolocation=(), payment=(), usb=()';

function parseCookies(req) {
  if (req._parsedCookies) return req._parsedCookies;
  const rawCookie = req.headers?.cookie;
  if (!rawCookie) {
    req._parsedCookies = {};
    return req._parsedCookies;
  }

  const cookies = {};
  const pairs = rawCookie.split(';');
  for (let i = 0; i < pairs.length; i += 1) {
    const pair = pairs[i];
    const eqIdx = pair.indexOf('=');
    if (eqIdx === -1) continue;
    const name = pair.slice(0, eqIdx).trim();
    if (!name) continue;
    const val = pair.slice(eqIdx + 1).trim();
    try {
      cookies[name] = decodeURIComponent(val);
    } catch (_) {
      cookies[name] = val;
    }
  }
  req._parsedCookies = cookies;
  return cookies;
}

function hasSessionCookie(req) {
  const cookies = parseCookies(req);
  return Object.hasOwn(cookies, 'nyaitter_session') || Object.hasOwn(cookies, 'session')
    || Object.hasOwn(cookies, 'nyaitter_accounts') || Object.hasOwn(cookies, 'nyaitter_stage_guest');
}

function apiCachePolicy(req, res, next) {
  res.vary('Cookie');
  res.vary('Authorization');
  res.vary('X-Api-Key');
  // ランキングなど、閲覧者に依存しない応答だけ各経路で公開に変更する。
  if (req.headers.authorization || req.headers['x-api-key'] || hasSessionCookie(req)) {
    res.setHeader('Cache-Control', 'private, no-store');
  }
  return next();
}

function extractToken(req) {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim() || null;
  }
  if (req.headers['x-api-key']) {
    return String(req.headers['x-api-key']).trim() || null;
  }
  // URLクエリのトークンはアクセスログ・Referer等に残るため受け付けない。
  const cookies = parseCookies(req);
  return cookies.nyaitter_session || cookies.session || null;
}

async function getSessionPrincipal(req, token) {
  const tokenHash = SessionManager.hashToken(token);
  const db = req.app.locals.dbAdapter;
  // getUserBySessionToken resolves the user through the user cache (updated or
  // invalidated whenever freeze/account_operation/profile/deletion is written),
  // so a principal built from it already holds a usable row. The fallback
  // path may return a cached row and is not marked.
  const fromSessionQuery = typeof db.getUserBySessionToken === 'function';
  const user = fromSessionQuery
    ? await getUserByCachedSession(db, tokenHash)
    : await (async () => {
      const sessionInfo = await new SessionManager({ dbAdapter: db }).validateToken(token);
      return sessionInfo ? db.getUserById(sessionInfo.userId) : null;
    })();
  if (!user || !isOrdinaryUserId(user.id)) {
    return null;
  }

  const principal = {
    id: user.id,
    tokenType: 'session',
    sessionTokenHash: tokenHash,
    isBot: false,
    admin: user.admin === true,
    frozen: Boolean(user.freeze),
    accountOperation: user.account_operation || null,
  };

  Object.defineProperty(principal, 'visibilityUser', {
    value: user,
    enumerable: false,
    writable: true,
  });
  Object.defineProperty(principal, 'sessionUserCurrent', {
    value: fromSessionQuery,
    enumerable: false,
    writable: true,
  });
  return principal;
}

// 同じセッションで続けて届く要求のたびに sessions を引き直さないよう、
// 短時間だけトークンと利用者の対応を覚える。失効・ログアウトは
// SessionManager の通知で即座に捨てる。
const SESSION_LOOKUP_TTL_MS = 30 * 1000;
const SESSION_LOOKUP_MAX_ENTRIES = 5000;
const sessionLookupCaches = new WeakMap();
const sessionLookupCacheMaps = new Set();

SessionManager.onInvalidate(() => {
  for (const cache of sessionLookupCacheMaps) cache.clear();
});

async function getUserByCachedSession(db, tokenHash) {
  const now = Date.now();
  const cache = sessionLookupCaches.get(db);
  const entry = cache?.get(tokenHash);
  if (entry) {
    if (entry.expiresAt > now) {
      const user = await db.getUserById(entry.userId);
      if (user) return user;
    }
    cache.delete(tokenHash);
  }
  const user = await db.getUserBySessionToken(tokenHash);
  if (!user) return null;
  let target = cache;
  if (!target) {
    target = new Map();
    sessionLookupCaches.set(db, target);
    sessionLookupCacheMaps.add(target);
  }
  if (target.size >= SESSION_LOOKUP_MAX_ENTRIES) {
    target.delete(target.keys().next().value);
  }
  target.set(tokenHash, { userId: Number(user.id), expiresAt: now + SESSION_LOOKUP_TTL_MS });
  return user;
}

async function getAuthenticatedPrincipal(req) {
  if (req._principalPromise) return req._principalPromise;
  req._principalPromise = resolveAuthenticatedPrincipal(req).then((principal) => {
    if (principal && !principal.guest) {
      try {
        const { touchUserActivity } = require('../services/IdleIdReclamation');
        void touchUserActivity(req.app?.locals?.dbAdapter, principal.visibilityUser || { id: principal.id });
      } catch {}
    }
    return principal;
  });
  return req._principalPromise;
}

async function resolveAuthenticatedPrincipal(req) {
  const token = extractToken(req);
  if (!token) return null;

  if (token.startsWith(config.auth.botTokenPrefix)) {
    const botManager = new BotTokenManager({
      dbAdapter: req.app.locals.dbAdapter,
    });
    const botInfo = await botManager.validateBotToken(token);
    if (botInfo) {
      const owner = await req.app.locals.dbAdapter.getUserById(botInfo.userId);
      if (!owner || !isOrdinaryUserId(owner.id)) return null;
      const principal = {
        id: botInfo.userId,
        tokenType: 'bot',
        realtimeCredentialKey: botInfo.tokenId ? `bot:${botInfo.tokenId}` : null,
        botTokenId: botInfo.tokenId || null,
        isBot: true,
        name: botInfo.name,
        admin: false,
        frozen: Boolean(owner.freeze),
        accountOperation: owner.account_operation || null,
      };
      Object.defineProperty(principal, 'visibilityUser', {
        value: owner,
        enumerable: false,
        writable: true,
      });
      return principal;
    }
  }

  const { OAUTH_ACCESS_PREFIX, oauthResource } = require('../mcp/oauthContext');
  if (token.startsWith('nyauth_') || token.startsWith(OAUTH_ACCESS_PREFIX)) {
    const mcpOAuth = token.startsWith(OAUTH_ACCESS_PREFIX);
    if (mcpOAuth && !req[oauthResource]) return null;
    const appAuth = mcpOAuth
      ? await require('../mcp/oauth').validateAccessToken(req.app.locals.dbAdapter, req[oauthResource], token)
      : await new NyaitterAuthManager({ dbAdapter: req.app.locals.dbAdapter }).validateAccessToken(token, req.app.locals.dbAdapter);
    if (appAuth) {
      const owner = await req.app.locals.dbAdapter.getUserById(appAuth.userId);
      if (!owner || !isOrdinaryUserId(owner.id)) return null;
      const principal = {
        id: appAuth.userId,
        tokenType: 'app',
        realtimeCredentialKey: appAuth.id != null ? `app-auth:${appAuth.id}` : null,
        isApp: true,
        ...(mcpOAuth ? {mcpOAuth:true} : {}),
        appId: appAuth.appId,
        appName: appAuth.appName,
        appAuthId: appAuth.id != null ? Number(appAuth.id) : null,
        appTokenHash: appAuth.appTokenHash || null,
        scopes: Array.isArray(appAuth.scopes) ? appAuth.scopes : [],
        admin: false,
        frozen: Boolean(owner.freeze),
        accountOperation: owner.account_operation || null,
      };
      Object.defineProperty(principal, 'visibilityUser', {
        value: owner,
        enumerable: false,
        writable: true,
      });
      return principal;
    }
    if (mcpOAuth) return null;
  }

  return getSessionPrincipal(req, token);
}

async function requireAuthAllowFrozen(req, res, next) {
  try {
    const principal = await getAuthenticatedPrincipal(req);
    if (!principal) {
      return res.status(401).json({
        error: 'Authentication required',
        message: 'この操作にはログインが必要です。',
      });
    }
    const user = principal.sessionUserCurrent && principal.visibilityUser
      ? principal.visibilityUser
      : await req.app.locals.dbAdapter.getUserById(principal.id, { fresh: true });
    if (!user) return res.status(401).json({ error: 'Authentication required' });
    principal.admin = principal.admin === true && user.admin === true;
    principal.frozen = Boolean(user.freeze);
    principal.accountOperation = user.account_operation || null;
    principal.visibilityUser = user;
    req.user = principal;
    if (!await require('../services/ReputationService').enforceAccess(req,res,principal)) return;
    return next();
  } catch (error) {
    console.error('[auth] requireAuthAllowFrozen error:', error);
    return res.status(500).json({ error: 'Authentication error' });
  }
}

async function requireAuth(req, res, next) {
  try {
    const principal = await getAuthenticatedPrincipal(req);
    if (!principal) {
      return res.status(401).json({
        error: 'Authentication required',
        message: 'この操作にはログインが必要です。',
      });
    }
    const user = principal.sessionUserCurrent && principal.visibilityUser
      ? principal.visibilityUser
      : await req.app.locals.dbAdapter.getUserById(principal.id, { fresh: true });
    if (!user) return res.status(401).json({ error: 'Authentication required' });
    principal.admin = principal.admin === true && user.admin === true;
    principal.frozen = Boolean(user.freeze);
    principal.accountOperation = user.account_operation || null;
    principal.visibilityUser = user;
    if (principal.frozen) {
      return res.status(403).json({
        error: 'Account frozen',
        message: '凍結中のアカウントではこの操作を実行できません。',
      });
    }
    if (principal.accountOperation) {
      return res.status(423).json({
        error: 'Account maintenance in progress',
        message: 'NyaitterIDの処理中です。完了するまで接続できません。',
      });
    }
    req.user = principal;
    if (!await require('../services/ReputationService').enforceAccess(req,res,principal)) return;
    return next();
  } catch (error) {
    console.error('[auth] requireAuth error:', error);
    return res.status(500).json({ error: 'Authentication error' });
  }
}

async function optionalAuth(req, res, next) {
  try {
    req.user = await getAuthenticatedPrincipal(req);
  } catch (error) {
    console.warn('[auth] optionalAuth validation failed:', error.message);
    req.user = null;
  }
  return next();
}

function isDevelopmentCorsMode() {
  // npm run dev は DEV_BYPASS_AUTH=true を設定するため、開発用途では
  // 一時公開先を含む任意のオリジンから利用できるようにする。
  return process.env.DEV_BYPASS_AUTH === 'true'
    && ['development', 'test'].includes(process.env.NODE_ENV || '');
}

function isCorsOriginAllowed(origin) {
  if (!origin) return false;
  const allowedOrigins = config.cors?.allowedOrigins || [];
  return (
    isDevelopmentCorsMode() ||
    config.cors?.allowUnknownClient === true ||
    allowedOrigins.includes('*') ||
    allowedOrigins.includes(origin)
  );
}

// 公開 API の許可（*、allowUnknownClient）と Cookie の信頼先を分ける。
function isExplicitClientOrigin(origin) {
  return Boolean(origin && origin !== '*' && config.cors?.allowedOrigins?.includes(origin));
}

function isServerOrigin(req) {
  const origin = req.headers.origin;
  if (!origin || origin === 'null') return false;
  const host = req.headers.host || req.get?.('host');
  if (host && origin === `${getRequestProtocol(req)}://${host}`) return true;

  if (config.federation?.publicUrl) {
    try {
      if (origin === new URL(config.federation.publicUrl).origin) return true;
    } catch (_) {
      // Invalid federation URL is not an allowed browser origin.
    }
  }

  return false;
}

function isSameOriginRequest(req) {
  const origin = req.headers.origin;
  if (!origin) return false;
  return isServerOrigin(req) || isDevelopmentCorsMode()
    || (config.cors?.credentials === true && isExplicitClientOrigin(origin));
}

function isAllowedRealtimeOrigin(req, port) {
  const origin = req.headers.origin;
  // ブラウザ以外のクライアントは Origin を送らない場合がある。
  if (!origin || isServerOrigin(req) || isExplicitClientOrigin(origin)) return true;
  const openClient = config.cors?.allowUnknownClient === true
    || origin === `http://localhost:${port}` || origin === `http://127.0.0.1:${port}`;
  return openClient && (isDevelopmentCorsMode() || !hasSessionCookie(req));
}

function csrfProtection(req, res, next) {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
    return next();
  }
  if (!hasSessionCookie(req)) return next();

  // Origin の無い Cookie 付き状態変更は、同一オリジンと確認できないため拒否する。
  // ブラウザの POST には Origin が必ず付く。
  if (isSameOriginRequest(req)) return next();

  // 信頼できないオリジンからCookieが同送される状態変更要求はCSRFとして拒否する。
  return res.status(403).json({ error: 'Cross-origin state-changing requests are not allowed' });
}

function flexibleCors(req, res, next) {
  const origin = req.headers.origin;
  const defaultPortOrigin = `http://localhost:${config.server?.port || 3000}`;
  const originAllowed = Boolean(
    origin && (isCorsOriginAllowed(origin) || origin === defaultPortOrigin),
  );

  res.vary('Origin');
  if (originAllowed) {
    res.header('Access-Control-Allow-Origin', origin);
    if (config.cors?.credentials === true && isSameOriginRequest(req)) {
      res.header('Access-Control-Allow-Credentials', 'true');
    }
  }

  res.header(
    'Access-Control-Allow-Headers',
    'Origin, X-Requested-With, Content-Type, Accept, Authorization, X-Api-Key, X-As-User-Id, X-Nyaitter-JS-Version, X-Nyaitter-Extension-Key',
  );
  res.header(
    'Access-Control-Allow-Methods',
    'GET, POST, PUT, PATCH, DELETE, OPTIONS',
  );
  res.header('Access-Control-Max-Age', String(config.cors?.preflightMaxAge || 600));

  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }

  return next();
}

// NyaitterConnect は外部アプリがブラウザから直接使う前提のため、
// そのエンドポイントに限って CORS を既定で許可する。
function connectCors(req, res, next) {
  const base = String(config.server?.apiEndpoint || '').replace(/\/+$/, '');
  const requestPath = String(req.path || '').replace(/\/+$/, '');
  const isConnectPath = requestPath === `${base}/connect`
    || requestPath.startsWith(`${base}/connect/`)
    || requestPath === `${base}/api/connect`
    || requestPath.startsWith(`${base}/api/connect/`);
  if (!isConnectPath) return next();

  const origin = req.headers.origin;
  res.header('Access-Control-Allow-Origin', origin || '*');
  res.vary('Origin');
  res.header(
    'Access-Control-Allow-Headers',
    'Origin, X-Requested-With, Content-Type, Accept, Authorization, X-Api-Key, X-As-User-Id, X-Nyaitter-JS-Version, X-Nyaitter-Extension-Key',
  );
  res.header(
    'Access-Control-Allow-Methods',
    'GET, POST, PUT, PATCH, DELETE, OPTIONS',
  );
  res.header('Access-Control-Max-Age', String(config.cors?.preflightMaxAge || 600));

  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }
  return next();
}

function securityHeaders(req, res, next) {
  const sec = config.security || {};

  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');

  if (sec.hsts?.enabled) {
    let hsts = `max-age=${sec.hsts.maxAge || 31536000}`;
    if (sec.hsts.includeSubDomains) hsts += '; includeSubDomains';
    res.setHeader('Strict-Transport-Security', hsts);
  }

  if (!res.getHeader('Content-Security-Policy')) {
    res.setHeader('Content-Security-Policy', DEFAULT_CSP);
  }

  res.setHeader('Permissions-Policy', PERMISSIONS_POLICY);
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');

  return next();
}

module.exports = {
  requireAuth,
  requireAuthAllowFrozen,
  optionalAuth,
  apiCachePolicy,
  csrfProtection,
  flexibleCors,
  connectCors,
  securityHeaders,
  getAuthenticatedPrincipal,
  extractToken,
  isSameOriginRequest,
  isAllowedRealtimeOrigin,
  isCorsOriginAllowed,
  buildContentSecurityPolicy,
};
