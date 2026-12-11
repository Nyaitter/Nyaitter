'use strict';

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
  const peer = normalizeIpAddress(req.socket?.remoteAddress);
  const trustProxy = config.server?.trustProxy;
  if (trustProxy) {
    if (isTrustedProxyPeer(req.socket?.remoteAddress)) {
      const cfIp = normalizeIpAddress(req.headers?.['cf-connecting-ip']);
      if (cfIp) return cfIp;
      const xRealIp = normalizeIpAddress(req.headers?.['x-real-ip']);
      if (xRealIp) return xRealIp;
      // X-Forwarded-For は前段プロキシが末尾へ実際の接続元を足す。
      // 先頭は送信者が自由に書けるため、末尾だけを採用する。
      const forwardedFor = String(req.headers?.['x-forwarded-for'] || '').split(',');
      const forwardedIp = normalizeIpAddress(forwardedFor[forwardedFor.length - 1]);
      if (forwardedIp) return forwardedIp;
      const reqIp = normalizeIpAddress(req.ip);
      if (reqIp) return reqIp;
      if (req.ip) return req.ip;
    } else if (typeof trustProxy === 'number') {
      // ホップ数が明示された構成では、Express が信頼するホップ数までで
      // 切り取った req.ip を使う。
      const reqIp = normalizeIpAddress(req.ip);
      if (reqIp) return reqIp;
      if (req.ip) return req.ip;
    }
    // trust proxy が真偽値で、直接の接続元が信頼できる前段でない場合は
    // 転送ヘッダー由来の req.ip を使わない。送信者が自由に書けるため、
    // レート制限や信頼IPの判定をすり抜けられてしまう。
    if (peer) return peer;
  }
  return peer
    || normalizeIpAddress(req.ip)
    || req.ip
    || req.socket?.remoteAddress
    || 'unknown';
}

// 接続元制限のキー。IPv6 は一時アドレスが同じ /64 内で回転するため、
// アドレス単位で数えると回転だけで制限を回避できる。/64 単位で数える。
function rateLimitIpKey(value) {
  const address = normalizeIpAddress(value);
  if (!address) return String(value || 'unknown');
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

module.exports = { getClientIp, normalizeIpAddress, rateLimitIpKey };
