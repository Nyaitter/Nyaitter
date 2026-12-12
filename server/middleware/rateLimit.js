'use strict';

const crypto = require('node:crypto');
const config = require('../config');
const { getClientIp, rateLimitIpKey } = require('../utils/clientIp');

// 接続元キーは IPv6 の /64 単位に揃える。キー生成側の書き方によらず効かせる。
function normalizeRateLimitKey(key) {
  const text = String(key);
  const normalized = text.startsWith('ip:') ? `ip:${rateLimitIpKey(text.slice(3))}` : text;
  if (normalized.length <= 128) return normalized;
  const digest = crypto.createHash('sha256').update(normalized).digest('hex');
  return `hash:${digest.slice(0, 32)}`;
}

function createRateLimiter(options = {}) {
  const windowMs = options.windowMs || config.rateLimit?.general?.windowMs || 60000;
  const max = options.max || config.rateLimit?.general?.max || 1000;
  const category = options.category || Object.keys(config.rateLimit || {}).find(key=>config.rateLimit[key]===options) || 'general';
  const keyGenerator = options.keyGenerator || ((req) => {
    if (req.user?.id) return `user:${req.user.id}`;
    return `ip:${getClientIp(req)}`;
  });

  const store = new Map(); // key -> { count, resetTime, blockedUntil }
  const maxTrackedKeys = Math.max(
    100,
    Number(options.maxTrackedKeys ?? config.rateLimit?.maxTrackedKeys) || 10000,
  );

  const pruneExpiredEntries = (now = Date.now()) => {
    for (const [key, entry] of store) {
      if (!entry || (entry.resetTime <= now && (!entry.blockedUntil || entry.blockedUntil <= now))) {
        store.delete(key);
      }
    }
  };

  // 保持件数は上限で止める。古い順に、失効済みとブロック中でないものを
  // 優先して落とす。走査は先頭の少数だけに限る。
  const makeRoom = (now = Date.now()) => {
    while (store.size >= maxTrackedKeys) {
      let oldestKey = null;
      let evictKey = null;
      let scanned = 0;
      for (const [key, entry] of store) {
        if (oldestKey === null) oldestKey = key;
        const expired = !entry
          || (entry.resetTime <= now && (!entry.blockedUntil || entry.blockedUntil <= now));
        if (expired) { evictKey = key; break; }
        if (!evictKey && (!entry.blockedUntil || entry.blockedUntil <= now)) evictKey = key;
        scanned += 1;
        if (scanned >= 16) break;
      }
      store.delete(evictKey || oldestKey);
    }
  };

  const touch = (key, entry) => {
    store.delete(key);
    store.set(key, entry);
  };

  const timer = setInterval(() => {
    pruneExpiredEntries();
  }, Math.max(10000, windowMs));
  timer.unref();

  return async function rateLimitMiddleware(req, res, next) {
    if (!config.rateLimit?.enabled) {
      return next();
    }

    let effectiveMax=max; let rules=null;
    try {
      if (options.resolvePrincipal && !req.user && req.app?.locals?.dbAdapter) req.user=await require('./auth').getAuthenticatedPrincipal(req);
      if (req.user && category!=='auth' && category!=='authAttempt') {
        const reputation=require('../services/ReputationService');
        rules=req.trustPolicy || await reputation.effectivePolicy(req.app.locals.dbAdapter,req.user);
        req.trustPolicy=rules;
        req.trustPolicyPrincipalId=req.user.id;
        if (!rules.exempt) effectiveMax=rules.rateLimits?.[category] ?? Math.max(1,Math.floor(max*rules.rateMultiplier));
      }
    } catch(error) {
      console.error('[rateLimit] status lookup:',error.message);
      return res.status(503).json({error:'利用状態を確認できませんでした'});
    }
    const now = Date.now();
    const ipKey=normalizeRateLimitKey(`ip:${getClientIp(req)}`);
    // ユーザー単位の制限は、同じ接続元でアカウントを切り替えると素通りになる。
    // ユーザーキーで数える場合は接続元キーでも数え、両方に上限を効かせる。
    const consumeIpBudget = () => {
      let ipEntry=store.get(ipKey);
      if (ipEntry?.blockedUntil && now<ipEntry.blockedUntil) {res.setHeader('Retry-After',Math.max(1,Math.ceil((ipEntry.blockedUntil-now)/1000)));res.status(429).json({error:'Too Many Requests'});return true;}
      if (!ipEntry || now>=ipEntry.resetTime) {if (!ipEntry) makeRoom(now);ipEntry={count:0,resetTime:now+windowMs};store.set(ipKey,ipEntry);} else touch(ipKey,ipEntry);
      ipEntry.count++;
      if (ipEntry.count>max) {res.setHeader('Retry-After',Math.max(1,Math.ceil((ipEntry.resetTime-now)/1000)));res.status(429).json({error:'Too Many Requests',message:'接続元からのリクエストが多すぎます。'});return true;}
      return false;
    };
    let ipCounted = false;
    if (options.resolvePrincipal && req.user && !rules?.exempt) {
      if (consumeIpBudget()) return;
      ipCounted = true;
    }
    const key = options.resolvePrincipal && (!req.user || rules?.exempt)?ipKey:normalizeRateLimitKey(keyGenerator(req));
    if (!ipCounted && key !== ipKey && key.startsWith('user:')) {
      if (consumeIpBudget()) return;
    }
    let entry = store.get(key);

    // 継続的過剰リクエストによる一時ブロック判定
    if (entry?.blockedUntil && now < entry.blockedUntil) {
      const retryAfterSec = Math.max(1, Math.ceil((entry.blockedUntil - now) / 1000));
      res.setHeader('Retry-After', retryAfterSec);
      return res.status(429).json({
        error: 'Too Many Requests',
        message: '過剰なリクエストが検出されたため、一時的にアクセスを制限しています。',
      });
    }

    if (!entry || now >= entry.resetTime) {
      if (!entry) makeRoom(now);
      entry = { count: 0, resetTime: now + windowMs, blockedUntil: 0 };
      store.set(key, entry);
    } else {
      touch(key, entry);
    }

    entry.count += 1;

    // 上限の2倍を超える過剰リクエストを発行した場合はクールダウンブロック
    if (entry.count > effectiveMax * 2) {
      entry.blockedUntil = now + Math.max(windowMs * 5, 300000);
      res.setHeader('Retry-After', Math.max(1, Math.ceil((entry.blockedUntil - now) / 1000)));
      return res.status(429).json({
        error: 'Too Many Requests',
        message: '過剰なリクエストが検出されたため、一時的にアクセスを制限しています。',
      });
    }

    if (entry.count > effectiveMax) {
      res.setHeader('Retry-After', Math.max(1, Math.ceil((entry.resetTime - now) / 1000)));
      return res.status(429).json({
        error: 'Too Many Requests',
        message: 'リクエストが多すぎます。しばらく待ってから再度お試しください。',
      });
    }

    res.setHeader('X-RateLimit-Limit', effectiveMax);
    res.setHeader('X-RateLimit-Remaining', Math.max(0, effectiveMax - entry.count));
    res.setHeader('X-RateLimit-Reset', Math.ceil(entry.resetTime / 1000));

    next();
  };
}

const generalLimiter = createRateLimiter({resolvePrincipal:true,category:'general'});
const authLimiter = createRateLimiter({
  category: 'auth',
  keyGenerator: req => `ip:${getClientIp(req)}`,
  windowMs: config.rateLimit?.auth?.windowMs,
  max: config.rateLimit?.auth?.max || 20,
});
const authAttemptLimiter = createRateLimiter({
  category: 'authAttempt',
  keyGenerator: req => `ip:${getClientIp(req)}`,
  windowMs: config.rateLimit?.authAttempt?.windowMs,
  max: config.rateLimit?.authAttempt?.max || 10,
});

const AUTH_ATTEMPT_PATH = /^\/(?:[^/]+\/(?:initiate|verify)|reauth\/[^/]+\/(?:initiate|verify)|link\/[^/]+\/(?:initiate|verify)|scratch\/(?:generate|verify)|account-recovery\/start|account-recovery\/[^/]+\/decision|login-approvals\/[^/]+\/decision|device\/requests(?:\/[^/]+\/decision)?|turnstile\/verify|dev-login|nyaitter-auth\/token)$/;
const TOKEN_EXCHANGE_PATH = /^\/(?:nyaitter-auth\/)?token$/;

// 同じルーターが複数の経路に載るため、制限はマウント位置ではなく
// 認証試行の種類で判定する。tokenExchangeOnly は認可ルーター自身の
// マウント配下で、トークン交換だけを数える。
function isAuthAttemptPath(path, { tokenExchangeOnly = false } = {}) {
  let normalized = String(path || '');
  try {
    normalized = decodeURIComponent(normalized);
  } catch (_) {
    // 復号できないパスはそのまま照合する。
  }
  normalized = normalized.toLowerCase().replace(/\/{2,}/g, '/').replace(/\/+$/, '') || '/';
  return tokenExchangeOnly ? TOKEN_EXCHANGE_PATH.test(normalized) : AUTH_ATTEMPT_PATH.test(normalized);
}

module.exports = {
  createRateLimiter,
  isAuthAttemptPath,
  generalLimiter,
  authLimiter,
  authAttemptLimiter,
  getClientIp,
};
