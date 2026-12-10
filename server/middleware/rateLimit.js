'use strict';

const net = require('node:net');
const config = require('../config');
const { isPublicAddress } = require('../utils/publicAddress');

// Cloudflare の公開送信元レンジ（https://www.cloudflare.com/ips/ ）。
// 転送ヘッダーは、直接の接続元がこのレンジか、同一ホスト・プライベート網の
// 前段プロキシ（cloudflared や nginx 等）のときだけ採用する。公開アドレスから
// 直接届いたリクエストのヘッダーは、送信者が自由に書けるため使わない。
const CLOUDFLARE_CIDRS = [
  '173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22',
  '141.101.64.0/18', '108.162.192.0/18', '190.93.240.0/20', '188.114.96.0/20',
  '197.234.240.0/22', '198.41.128.0/17', '162.158.0.0/15', '104.16.0.0/13',
  '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22',
  '2400:cb00::/32', '2606:4700::/32', '2803:f800::/32', '2405:b500::/32',
  '2405:8100::/32', '2a06:98c0::/29', '2c0f:f248::/32',
];

function ipv4ToInt(address) {
  const parts = address.split('.').map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return null;
  return ((parts[0] * 256 + parts[1]) * 256 + parts[2]) * 256 + parts[3];
}

function ipv6ToBigInt(address) {
  let addr = address.toLowerCase();
  if (addr.includes('.')) {
    const lastColon = addr.lastIndexOf(':');
    const v4 = ipv4ToInt(addr.slice(lastColon + 1));
    if (v4 === null || lastColon < 0) return null;
    addr = `${addr.slice(0, lastColon)}:${Math.floor(v4 / 65536).toString(16)}:${(v4 % 65536).toString(16)}`;
  }
  const [head, tail] = addr.split('::');
  const headParts = head ? head.split(':') : [];
  const tailParts = tail ? tail.split(':') : [];
  if (headParts.length + tailParts.length > 8) return null;
  const zeros = Array(8 - headParts.length - tailParts.length).fill('0');
  const parts = [...headParts, ...zeros, ...tailParts];
  if (parts.length !== 8 || parts.some((p) => !/^[0-9a-f]{1,4}$/.test(p))) return null;
  return parts.reduce((acc, p) => (acc << 16n) + BigInt(parseInt(p, 16)), 0n);
}

function ipInCidr(address, cidr) {
  const [base, prefixText] = cidr.split('/');
  const prefix = Number(prefixText);
  const family = net.isIP(address);
  if (!family || family !== net.isIP(base)) return false;
  if (family === 4) {
    const addrInt = ipv4ToInt(address);
    const baseInt = ipv4ToInt(base);
    if (addrInt === null || baseInt === null || prefix < 0 || prefix > 32) return false;
    if (prefix === 0) return true;
    const mask = (0xffffffff << (32 - prefix)) >>> 0;
    return (addrInt & mask) === (baseInt & mask);
  }
  const addrBig = ipv6ToBigInt(address);
  const baseBig = ipv6ToBigInt(base);
  if (addrBig === null || baseBig === null || prefix < 0 || prefix > 128) return false;
  if (prefix === 0) return true;
  const shift = BigInt(128 - prefix);
  return (addrBig >> shift) === (baseBig >> shift);
}

function isTrustedProxyPeer(remoteAddress) {
  if (!remoteAddress || typeof remoteAddress !== 'string') return false;
  let address = remoteAddress.trim().toLowerCase();
  if (address.startsWith('::ffff:')) address = address.slice('::ffff:'.length);
  if (!net.isIP(address)) return false;
  // ループバック・プライベートな接続元は同一ホスト/網内の前段プロキシとみなす
  if (!isPublicAddress(address)) return true;
  return CLOUDFLARE_CIDRS.some((cidr) => ipInCidr(address, cidr));
}

/**
 * 堅牢なIPアドレス抽出ヘルパー
 * プロキシ背後および直接接続から安全にIPを取得
 */
// 同じアドレスの表記ゆれで制限キーが分かれないよう、IP は正規形に揃える。
// IP でない値は null を返し、転送ヘッダーとしては採用しない。
function normalizeIpAddress(value) {
  if (typeof value !== 'string') return null;
  let address = value.trim().toLowerCase();
  if (address.startsWith('::ffff:') && net.isIP(address.slice('::ffff:'.length)) === 4) {
    address = address.slice('::ffff:'.length);
  }
  const family = net.isIP(address);
  if (family === 4) return address;
  if (family !== 6) return null;
  const value128 = ipv6ToBigInt(address);
  if (value128 === null) return null;
  const groups = [];
  for (let shift = 112n; shift >= 0n; shift -= 16n) {
    groups.push(Number((value128 >> shift) & 0xffffn));
  }
  // 最も長い 0 の並び（2つ以上）を :: に圧縮する。
  let bestStart = -1;
  let bestLength = 0;
  for (let i = 0; i < groups.length;) {
    if (groups[i] !== 0) { i += 1; continue; }
    let j = i;
    while (j < groups.length && groups[j] === 0) j += 1;
    if (j - i > bestLength) { bestStart = i; bestLength = j - i; }
    i = j;
  }
  const hex = groups.map((group) => group.toString(16));
  if (bestLength < 2) return hex.join(':');
  const head = hex.slice(0, bestStart).join(':');
  const tail = hex.slice(bestStart + bestLength).join(':');
  return `${head}::${tail}`;
}

function getClientIp(req) {
  if (config.server?.trustProxy) {
    const peerTrusted = isTrustedProxyPeer(req.socket?.remoteAddress);
    if (peerTrusted) {
      const cfIp = normalizeIpAddress(req.headers['cf-connecting-ip']);
      if (cfIp) return cfIp;
    }

    const reqIp = normalizeIpAddress(req.ip);
    if (reqIp) return reqIp;
    if (req.ip) return req.ip;

    if (peerTrusted) {
      const xRealIp = normalizeIpAddress(req.headers['x-real-ip']);
      if (xRealIp) return xRealIp;
    }
  }
  return normalizeIpAddress(req.ip)
    || normalizeIpAddress(req.socket?.remoteAddress)
    || req.ip
    || req.socket?.remoteAddress
    || 'unknown';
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
    const ipKey=`ip:${getClientIp(req)}`;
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
    const key = options.resolvePrincipal && (!req.user || rules?.exempt)?ipKey:keyGenerator(req);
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

module.exports = {
  createRateLimiter,
  generalLimiter,
  authLimiter,
  authAttemptLimiter,
  getClientIp,
};
