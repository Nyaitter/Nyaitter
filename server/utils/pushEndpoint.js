'use strict';

const dns = require('node:dns').promises;
const https = require('node:https');
const { isPublicAddress } = require('./publicAddress');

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

const PUSH_AGENT_CACHE_TTL_MS = 60 * 1000;
const PUSH_AGENT_CACHE_MAX_ENTRIES = 256;
const pushAgentCache = new Map();

// 購読先ホストの種類だけ増える。使われなくなったホストの Agent が
// プロセスに残り続けないよう、件数に上限を設ける。
function destroyPushAgent(entry) {
  try {
    entry?.agent?.destroy?.();
  } catch (_) {}
}

function prunePushAgentCache(now) {
  if (pushAgentCache.size <= PUSH_AGENT_CACHE_MAX_ENTRIES) return;
  for (const [hostname, entry] of pushAgentCache) {
    if (pushAgentCache.size <= PUSH_AGENT_CACHE_MAX_ENTRIES) break;
    if (entry.expiresAt <= now) {
      pushAgentCache.delete(hostname);
      destroyPushAgent(entry);
    }
  }
  while (pushAgentCache.size > PUSH_AGENT_CACHE_MAX_ENTRIES) {
    const oldest = pushAgentCache.keys().next().value;
    if (oldest === undefined) break;
    destroyPushAgent(pushAgentCache.get(oldest));
    pushAgentCache.delete(oldest);
  }
}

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
  if (cached) {
    pushAgentCache.delete(hostname);
    destroyPushAgent(cached);
  }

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
  prunePushAgentCache(Date.now());
  return agent;
}

module.exports = { isAllowedPushEndpoint, resolvePushEndpointAgent };
