'use strict';

const https = require('node:https');
const net = require('node:net');
const { isPublicAddress, resolvePublicAddresses, createPinnedHttpsAgent } = require('./publicAddress');

// 利用者が宛先を選ぶ外部 API への JSON 送受信用。
// https・標準ポート・公開アドレスのみ許可し、接続先は検証済みの解決結果へ
// 固定する。リダイレクトは追従しない（呼び出し側が 3xx を失敗として扱う）。

function invalidTarget(message) {
  const err = new Error(message);
  err.status = 400;
  err.code = 'invalid_remote_server';
  return err;
}

async function fetchPublicJson(rawUrl, { method = 'GET', body = null, headers = {}, timeoutMs = 10000, maxResponseBytes = 256 * 1024 } = {}) {
  let target;
  try {
    target = new URL(rawUrl);
  } catch (_) {
    throw invalidTarget('サーバーURLの形式が不正です。');
  }
  if (target.protocol !== 'https:' || target.username || target.password || (target.port && target.port !== '443')) {
    throw invalidTarget('https の標準ポートで公開されているサーバーURLを指定してください。');
  }
  const hostname = target.hostname.toLowerCase().replace(/\.$/, '');
  if (!hostname || hostname === 'localhost' || hostname.endsWith('.localhost')) {
    throw invalidTarget('指定されたサーバーへは接続できません。');
  }

  let records;
  const ipFamily = net.isIP(hostname);
  if (ipFamily) {
    if (!isPublicAddress(hostname)) {
      throw invalidTarget('指定されたサーバーへは接続できません。');
    }
    records = [{ address: hostname, family: ipFamily }];
  } else {
    try {
      records = await resolvePublicAddresses(hostname);
    } catch (_) {
      throw invalidTarget('指定されたサーバーへは接続できません。');
    }
  }

  const payload = body == null ? null : Buffer.from(JSON.stringify(body), 'utf8');
  const agent = createPinnedHttpsAgent(records);
  try {
    return await new Promise((resolve, reject) => {
      const req = https.request({
        method,
        hostname,
        port: 443,
        path: `${target.pathname}${target.search}`,
        agent,
        servername: hostname,
        timeout: timeoutMs,
        headers: {
          Accept: 'application/json',
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}),
          ...headers,
        },
      }, (res) => {
        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > maxResponseBytes) {
            req.destroy(new Error('response too large'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          let data = {};
          try {
            data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch (_) {
            data = {};
          }
          resolve({ status: res.statusCode || 0, ok: (res.statusCode || 0) >= 200 && (res.statusCode || 0) < 300, data });
        });
      });
      req.on('timeout', () => req.destroy(new Error('request timed out')));
      req.on('error', (error) => {
        const err = new Error('リモートサーバーへの接続に失敗しました。');
        err.status = 502;
        err.code = 'remote_server_unreachable';
        err.cause = error;
        reject(err);
      });
      if (payload) req.write(payload);
      req.end();
    });
  } finally {
    agent.destroy();
  }
}

module.exports = { fetchPublicJson };
