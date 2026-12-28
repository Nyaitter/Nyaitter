'use strict';

const crypto = require('node:crypto');
const net = require('node:net');
const config = require('../config');
const { isPublicAddress } = require('./publicAddress');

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

// NYAITTER_TRUST_PROXY_HOPS に範囲を書いた場合は、その範囲だけを信頼する。
const TRUSTED_RANGE_KEYWORDS = {
  loopback: ['127.0.0.0/8', '::1/128'],
  linklocal: ['169.254.0.0/16', 'fe80::/10'],
  uniquelocal: ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', 'fc00::/7'],
};
let trustedRangesCache = { value: null, ranges: [] };

function trustedRanges(value) {
  if (trustedRangesCache.value === value) return trustedRangesCache.ranges;
  const ranges = [];
  for (const part of String(value).split(',')) {
    const item = part.trim().toLowerCase();
    if (!item) continue;
    if (TRUSTED_RANGE_KEYWORDS[item]) {
      ranges.push(...TRUSTED_RANGE_KEYWORDS[item]);
    } else if (item.includes('/')) {
      ranges.push(item);
    } else if (net.isIP(item)) {
      ranges.push(`${item}/${net.isIP(item) === 4 ? 32 : 128}`);
    }
  }
  trustedRangesCache = { value, ranges };
  return ranges;
}

function isTrustedProxyPeer(remoteAddress, trustProxy = config.server?.trustProxy) {
  if (!trustProxy) return false;
  const address = normalizeIpAddress(remoteAddress);
  if (!address) return false;
  if (typeof trustProxy === 'string') {
    return trustedRanges(trustProxy).some((cidr) => ipInCidr(address, cidr));
  }
  if (!isPublicAddress(address)) return true;
  return CLOUDFLARE_CIDRS.some((cidr) => ipInCidr(address, cidr));
}

function hasTrustedProxyPeer(req) {
  return isTrustedProxyPeer(req?.socket?.remoteAddress);
}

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

// 転送ヘッダーは信頼できる接続元からのときだけ採用する。
// それ以外は直接の接続元を使い、正規化できない値は採用しない。
function getClientIp(req) {
  if (req && typeof req === 'object' && typeof req._clientIp === 'string') return req._clientIp;
  const peer = normalizeIpAddress(req?.socket?.remoteAddress);
  let ip = null;
  if (peer && hasTrustedProxyPeer(req)) {
    const cfIp = normalizeIpAddress(req.headers?.['cf-connecting-ip']);
    if (cfIp) ip = cfIp;
    const xRealIp = ip ? null : normalizeIpAddress(req.headers?.['x-real-ip']);
    if (xRealIp) ip = xRealIp;
    const forwarded = ip ? null : forwardedForEntry(req.headers?.['x-forwarded-for']);
    if (forwarded) ip = forwarded;
  }
  if (!ip) ip = peer || normalizeIpAddress(req?.ip) || 'unknown';
  if (req && typeof req === 'object') {
    try { req._clientIp = ip; } catch (_) { /* 読み取り専用のオブジェクトはメモ化しない */ }
  }
  return ip;
}

// X-Forwarded-For は前段が末尾へ実際の接続元を足す。ホップ数が
// 明示された場合はその数だけ末尾から戻り、それ以外は末尾を使う。
function forwardedForEntry(value) {
  if (typeof value !== 'string' || !value) return null;
  const tail = value.length > 4096 ? value.slice(-4096) : value;
  const entries = tail.split(',');
  if (value.length > 4096) entries.shift();
  const trustProxy = config.server?.trustProxy;
  const index = typeof trustProxy === 'number'
    ? Math.max(0, entries.length - trustProxy)
    : entries.length - 1;
  return normalizeIpAddress(entries[index]);
}

// 接続元制限のキー。IPv6 は一時アドレスが同じ /64 内で回転するため、
// アドレス単位で数えると回転だけで制限を回避できる。/64 単位で数える。
function rateLimitIpKey(value) {
  const address = normalizeIpAddress(value);
  if (!address) {
    const digest = crypto.createHash('sha256').update(String(value || 'unknown')).digest('hex');
    return `hash:${digest.slice(0, 32)}`;
  }
  if (net.isIP(address) !== 6) return address;
  const value128 = ipv6ToBigInt(address);
  if (value128 === null) return address;
  const prefix = value128 >> 64n;
  const groups = [];
  for (let shift = 48n; shift >= 0n; shift -= 16n) {
    groups.push(Number((prefix >> shift) & 0xffffn).toString(16));
  }
  return `${groups.join(':')}::/64`;
}

// 表示回数の重複排除に使う閲覧者鍵。詳細経路と同じ形にする。
function viewerKeyForRequest(req, userId) {
  return userId ? `user:${userId}` : `guest:${getClientIp(req) || 'unknown'}`;
}

module.exports = { getClientIp, hasTrustedProxyPeer, isTrustedProxyPeer, normalizeIpAddress, rateLimitIpKey, viewerKeyForRequest };
