'use strict';

process.env.TRUST_PROXY = 'true';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { getClientIp } = require('./rateLimit');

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
