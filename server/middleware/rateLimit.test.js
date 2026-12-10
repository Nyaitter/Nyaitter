'use strict';

process.env.TRUST_PROXY = 'true';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { getClientIp, createRateLimiter } = require('./rateLimit');

function mockReq({ remoteAddress, headers = {}, ip = null }) {
  return { headers, ip, socket: { remoteAddress } };
}

test('公開アドレスからの直接接続では cf-connecting-ip を採用しない', () => {
  const req = mockReq({
    remoteAddress: '203.0.113.77',
    headers: { 'cf-connecting-ip': '198.51.100.9' },
    ip: '203.0.113.77',
  });
  assert.equal(getClientIp(req), '203.0.113.77');
});

test('Cloudflare レンジからの接続では cf-connecting-ip を採用する', () => {
  const req = mockReq({
    remoteAddress: '104.24.10.20',
    headers: { 'cf-connecting-ip': '198.51.100.9' },
    ip: '104.24.10.20',
  });
  assert.equal(getClientIp(req), '198.51.100.9');
});

test('ループバックの前段プロキシからの接続では cf-connecting-ip を採用する', () => {
  const req = mockReq({
    remoteAddress: '127.0.0.1',
    headers: { 'cf-connecting-ip': '198.51.100.9' },
    ip: '127.0.0.1',
  });
  assert.equal(getClientIp(req), '198.51.100.9');
});

test('IPv6 の Cloudflare レンジと ::ffff: 剥がしを扱える', () => {
  const req = mockReq({
    remoteAddress: '::ffff:104.24.10.20',
    headers: { 'cf-connecting-ip': '2001:db8::5' },
    ip: '104.24.10.20',
  });
  assert.equal(getClientIp(req), '2001:db8::5');

  const req6 = mockReq({
    remoteAddress: '2606:4700:4700::1111',
    headers: { 'cf-connecting-ip': '2001:db8::6' },
    ip: '2606:4700:4700::1111',
  });
  assert.equal(getClientIp(req6), '2001:db8::6');
});

function mockRateLimitRes() {
  return {
    statusCode: 200,
    headers: {},
    setHeader(name, value) { this.headers[name] = value; },
    status(code) { this.statusCode = code; return this; },
    json() { return this; },
  };
}

function mockRateLimitReq(ip) {
  return { headers: {}, ip, socket: { remoteAddress: ip } };
}

test('上限超過で 429 になり、超過が続くとブロックされ、ブロック経過後は回復する', async () => {
  const { mock } = require('node:test');
  mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  try {
    const limiter = createRateLimiter({ category: 'general', windowMs: 60000, max: 3 });
    const run = async () => {
      const res = mockRateLimitRes();
      let passed = false;
      await limiter(mockRateLimitReq('203.0.113.10'), res, () => { passed = true; });
      return { passed, statusCode: res.statusCode };
    };
    for (let i = 0; i < 3; i += 1) assert.equal((await run()).passed, true);
    for (let i = 0; i < 3; i += 1) assert.equal((await run()).statusCode, 429);
    // 上限の2倍を超えたのでブロックされる。
    assert.equal((await run()).statusCode, 429);
    // ウィンドウが過ぎてもブロック中は 429 のまま。
    mock.timers.tick(60000);
    assert.equal((await run()).statusCode, 429);
    // ブロック期間 (最低 300 秒) が過ぎると回復する。
    mock.timers.tick(300000);
    assert.equal((await run()).passed, true);
  } finally {
    mock.timers.reset();
  }
});

test('ストアが上限を超えて溜まっても、新規キーの処理はストアサイズに比例しない', async () => {
  let counter = 0;
  const limiter = createRateLimiter({
    category: 'general',
    windowMs: 600000,
    max: 1000000000,
    maxTrackedKeys: 1000,
    keyGenerator: () => `user:${counter}`,
  });
  const runOnce = async () => {
    const res = mockRateLimitRes();
    await limiter(mockRateLimitReq('127.0.0.1'), res, () => {});
  };
  const fillCount = 8000;
  for (counter = 0; counter < fillCount; counter += 1) await runOnce();
  const trials = 300;
  const start = process.hrtime.bigint();
  for (let i = 0; i < trials; i += 1) {
    counter = fillCount + i;
    await runOnce();
  }
  const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;
  assert.ok(
    elapsedMs < 30,
    `新規キー ${trials} 件の処理に ${elapsedMs.toFixed(1)}ms かかった (ストア走査が残っている可能性)`,
  );
});

test('同じ IPv6 アドレスの表記ゆれは同じキーに正規化される', () => {
  const variants = [
    '2001:db8::5',
    '2001:0DB8:0000:0000:0000:0000:0000:0005',
    '2001:db8:0:0:0:0:0:5',
  ];
  const results = variants.map((value) => getClientIp(mockReq({
    remoteAddress: '127.0.0.1',
    headers: { 'cf-connecting-ip': value },
    ip: '127.0.0.1',
  })));
  assert.deepEqual([...new Set(results)], ['2001:db8::5']);
});

test('IP でない cf-connecting-ip は採用せず接続元を使う', () => {
  const req = mockReq({
    remoteAddress: '127.0.0.1',
    headers: { 'cf-connecting-ip': 'not-an-ip-1' },
    ip: '127.0.0.1',
  });
  assert.equal(getClientIp(req), '127.0.0.1');
});

test('IPv4-mapped IPv6 の接続元は IPv4 表記に正規化される', () => {
  const req = mockReq({ remoteAddress: '::ffff:203.0.113.77', headers: {}, ip: '::ffff:203.0.113.77' });
  assert.equal(getClientIp(req), '203.0.113.77');
});
