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
  const [first, second, third] = octets;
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
    (first === 198 && (second === 18 || second === 19)) ||
    (first === 198 && second === 51 && third === 100) ||
    (first === 203 && second === 0 && third === 113)
  );
}

function parseIpv6(address) {
  let value = address.toLowerCase();
  const embedded = /(\d+\.\d+\.\d+\.\d+)$/.exec(value);
  if (embedded) {
    const octets = embedded[1].split('.').map(Number);
    if (octets.length !== 4 || octets.some((part) => part > 255)) return null;
    const high = ((octets[0] << 8) | octets[1]).toString(16);
    const low = ((octets[2] << 8) | octets[3]).toString(16);
    value = `${value.slice(0, embedded.index)}${high}:${low}`;
  }
  const halves = value.split('::');
  if (halves.length > 2) return null;
  const parseHalf = (half) => (half === '' ? [] : half.split(':').map((part) => Number.parseInt(part, 16)));
  const head = parseHalf(halves[0]);
  const tail = halves.length === 2 ? parseHalf(halves[1]) : [];
  if (halves.length === 1 && head.length !== 8) return null;
  if (head.length + tail.length > 8) return null;
  const hextets = [...head, ...Array(8 - head.length - tail.length).fill(0), ...tail];
  return hextets.every((part) => Number.isInteger(part) && part >= 0 && part <= 0xffff) ? hextets : null;
}

function isPublicAddress(address) {
  const family = net.isIP(address);
  if (family === 4) return !isPrivateIpv4(address);
  if (family !== 6) return false;

  const hextets = parseIpv6(address);
  if (!hextets) return false;
  const [first, second, third] = hextets;
  // IPv4射影アドレスは埋め込まれたIPv4で判定する。
  if (hextets.slice(0, 5).every((part) => part === 0) && hextets[5] === 0xffff) {
    return !isPrivateIpv4(`${hextets[6] >> 8}.${hextets[6] & 0xff}.${hextets[7] >> 8}.${hextets[7] & 0xff}`);
  }
  // 公開Webサーバーが使うグローバルユニキャスト以外は通さない。
  // NAT64などの変換用プレフィックスもここで外れる。
  if ((first & 0xe000) !== 0x2000) return false;
  // グローバルユニキャスト内の特殊用途レンジ。6to4とTeredoは
  // 内部IPv4を埋め込んで変換先にできるため含める。
  if (first === 0x2002) return false;
  if (first === 0x2001 && (
    second === 0x0000 ||
    second === 0x0002 ||
    second === 0x0003 ||
    (second & 0xfff0) === 0x0010 ||
    (second & 0xfff0) === 0x0020 ||
    second === 0x0db8 ||
    (second === 0x0004 && third === 0x0112)
  )) return false;
  if (first === 0x3fff && (second & 0xf000) === 0) return false;
  return true;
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
