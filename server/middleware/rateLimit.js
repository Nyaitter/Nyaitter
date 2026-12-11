'use strict';

const config = require('../config');
const { getClientIp, rateLimitIpKey } = require('../utils/clientIp');

// 接続元キーは IPv6 の /64 単位に揃える。キー生成側の書き方によらず効かせる。
function normalizeRateLimitKey(key) {
  const text = String(key);
  return text.startsWith('ip:') ? `ip:${rateLimitIpKey(text.slice(3))}` : text;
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

  const PRUNE_INTERVAL_MS = 1000;
  let lastPruneAt = 0;

  const pruneExpiredEntries = (now = Date.now()) => {
    lastPruneAt = now;
    for (const [key, entry] of store) {
      if (!entry || (entry.resetTime <= now && (!entry.blockedUntil || entry.blockedUntil <= now))) {
        store.delete(key);
      }
    }
  };

  const trimStore = (now = Date.now()) => {
    if (store.size < maxTrackedKeys) return;
    // 上限超過時の回収は失効済みエントリだけを落とす。ブロック中・ウィンドウ内の
    // エントリを追い出すと、別キーを大量に作るだけで制限を回避できてしまう。
    // 落とせるものが無ければ一時的に上限を超えて保持する。
    // 回収の全走査は間隔を空ける。失効済みエントリは判定に使われないため、
    // 回収が遅れても制限の効きは変わらない。
    if (now - lastPruneAt < PRUNE_INTERVAL_MS) return;
    pruneExpiredEntries(now);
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
      if (!ipEntry || now>=ipEntry.resetTime) {if (!ipEntry) trimStore(now);ipEntry={count:0,resetTime:now+windowMs};store.set(ipKey,ipEntry);}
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
      if (!entry) trimStore(now);
      entry = { count: 0, resetTime: now + windowMs, blockedUntil: 0 };
      store.set(key, entry);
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

const AUTH_ATTEMPT_PATH = /^\/(?:[^/]+\/(?:initiate|verify)|link\/[^/]+\/(?:initiate|verify)|scratch\/(?:generate|verify)|account-recovery\/start|account-recovery\/[^/]+\/decision|login-approvals\/[^/]+\/decision|device\/requests(?:\/[^/]+\/decision)?|turnstile\/verify|dev-login|nyaitter-auth\/token)$/;
const TOKEN_EXCHANGE_PATH = /^\/(?:nyaitter-auth\/)?token$/;

// 同じルーターが複数の経路に載るため、制限はマウント位置ではなく
// 認証試行の種類で判定する。tokenExchangeOnly は認可ルーター自身の
// マウント配下で、トークン交換だけを数える。
function isAuthAttemptPath(path, { tokenExchangeOnly = false } = {}) {
  return tokenExchangeOnly ? TOKEN_EXCHANGE_PATH.test(path) : AUTH_ATTEMPT_PATH.test(path);
}

module.exports = {
  createRateLimiter,
  isAuthAttemptPath,
  generalLimiter,
  authLimiter,
  authAttemptLimiter,
  getClientIp,
};
