'use strict';

const dns = require('node:dns').promises;
const https = require('node:https');
const net = require('node:net');

// 利用者が宛先を選べる外部接続で共有する公開アドレス判定。
// 内部アドレスへ接続させないための要であり、判定はここ一箇所に置く。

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

// ホスト名の解決結果が全て公開アドレスのときだけレコードを返す。
// 1件でも内部アドレスが混ざれば例外にする（DNS リバインディング対策として
// 呼び出し側は返ったレコードへ接続先を固定すること）。
async function resolvePublicAddresses(hostname) {
  const records = await dns.lookup(hostname, { all: true, verbatim: true });
  if (!Array.isArray(records) || records.length === 0 || records.length > 16) {
    throw new Error('URL host could not be resolved');
  }
  if (records.some((record) => !isPublicAddress(record.address))) {
    throw new Error('URL host resolves to a non-public address');
  }
  return records;
}

function createPinnedHttpsAgent(records) {
  return new https.Agent({
    keepAlive: false,
    lookup: (_hostname, options, callback) => {
      if (options && options.all) {
        callback(null, records.map((record) => ({ address: record.address, family: record.family })));
        return;
      }
      callback(null, records[0].address, records[0].family);
    },
  });
}

module.exports = {
  isPrivateIpv4,
  isPublicAddress,
  resolvePublicAddresses,
  createPinnedHttpsAgent,
};
