'use strict';

const dns = require('node:dns').promises;
const https = require('node:https');
const net = require('node:net');

// 購読先のホストはブラウザや端末のプッシュサービスごとに異なるため、
// 特定のベンダー名では絞らない。https の公開ホスト名であることだけを
// 確認し、内部アドレスへの送信を防ぐ。
function isAllowedPushEndpoint(endpoint) {
  if (typeof endpoint !== 'string' || endpoint.length > 4096) return false;
  let url;
  try {
    url = new URL(endpoint);
  } catch (_) {
    return false;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash) return false;
  const host = url.hostname.toLowerCase();
  if (!host || !host.includes('.')) return false;
  if (host === 'localhost' || host.endsWith('.localhost')) return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return false;
  if (host.startsWith('[')) return false;
  return true;
}

function isPrivateIpv4(address) {
  const octets = address.split('.').map(Number);
  if (octets.length !== 4 || octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return true;
  }
  const [first, second] = octets;
  return (
    first === 0 ||
    first === 10 ||
    first === 127 ||
    first >= 224 ||
    (first === 100 && second >= 64 && second <= 127) ||
    (first === 169 && second === 254) ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 0) ||
    (first === 192 && second === 168) ||
    (first === 198 && (second === 18 || second === 19))
  );
}

function isPublicAddress(address) {
  const family = net.isIP(address);
  if (family === 4) return !isPrivateIpv4(address);
  if (family !== 6) return false;

  const normalized = address.toLowerCase();
  if (normalized.startsWith('::ffff:')) {
    return !isPrivateIpv4(normalized.slice('::ffff:'.length));
  }
  return !(
    normalized === '::' ||
    normalized === '::1' ||
    normalized.startsWith('fc') ||
    normalized.startsWith('fd') ||
    normalized.startsWith('fe8') ||
    normalized.startsWith('fe9') ||
    normalized.startsWith('fea') ||
    normalized.startsWith('feb') ||
    normalized.startsWith('ff')
  );
}

const PUSH_AGENT_CACHE_TTL_MS = 60 * 1000;
const pushAgentCache = new Map();

// 送信先ホストの解決結果がすべて公開アドレスのときだけ、そのアドレスへ
// 接続先を固定した Agent を返す。解決できない場合と内部アドレスを含む
// 場合は null を返し、呼び出し側は送信しない。
async function resolvePushEndpointAgent(endpoint) {
  let hostname;
  try {
    hostname = new URL(endpoint).hostname.toLowerCase();
  } catch (_) {
    return null;
  }
  if (!hostname) return null;

  const cached = pushAgentCache.get(hostname);
  if (cached && cached.expiresAt > Date.now()) return cached.agent;

  let records;
  try {
    records = await dns.lookup(hostname, { all: true, verbatim: true });
  } catch (_) {
    return null;
  }
  if (!Array.isArray(records) || records.length === 0 || records.length > 16) return null;
  if (records.some((record) => !isPublicAddress(record.address))) return null;

  const agent = new https.Agent({
    keepAlive: true,
    lookup: (host, options, callback) => {
      if (options && options.all) {
        callback(null, records.map((record) => ({ address: record.address, family: record.family })));
        return;
      }
      callback(null, records[0].address, records[0].family);
    },
  });
  pushAgentCache.set(hostname, { agent, expiresAt: Date.now() + PUSH_AGENT_CACHE_TTL_MS });
  return agent;
}

module.exports = { isAllowedPushEndpoint, resolvePushEndpointAgent };
