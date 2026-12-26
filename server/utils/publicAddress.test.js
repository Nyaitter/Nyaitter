'use strict';

// 利用者が宛先を選べる外部接続で、特殊用途アドレスを公開アドレスとして
// 通さないことの回帰テスト。変換用プレフィックスは内部IPv4を埋め込めるため、
// 接続先固定だけでは内部到達を防げない。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { isPublicAddress } = require('./publicAddress');

test('通常の公開アドレスは通る', () => {
  for (const address of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111', '2001:4860:4860::8888']) {
    assert.equal(isPublicAddress(address), true, address);
  }
});

test('内部・特殊用途のIPv4は通らない', () => {
  for (const address of [
    '127.0.0.1', '10.0.0.1', '172.16.0.1', '192.168.0.1', '169.254.169.254',
    '100.64.0.1', '0.0.0.0', '192.0.2.1', '198.51.100.1', '203.0.113.1',
    '198.18.0.1', '224.0.0.1', '240.0.0.1',
  ]) {
    assert.equal(isPublicAddress(address), false, address);
  }
});

test('内部・特殊用途のIPv6は通らない', () => {
  for (const address of [
    '::1', '::', 'fe80::1', 'fd00::1', 'fc00::1', 'ff02::1',
    '::ffff:127.0.0.1', '::ffff:7f00:1',
    // NAT64・6to4・Teredo は内部IPv4を埋め込んで変換先にできる。
    '64:ff9b::a9fe:a9fe', '64:ff9b:1::a9fe:a9fe',
    '2002:7f00:1::1', '2001:0:7f00:1::1',
    // 文書用・ベンチマーク用などの特殊用途レンジ。
    '2001:db8::1', '2001:2::1', '2001:20::1', '100::1', '5f00::1',
  ]) {
    assert.equal(isPublicAddress(address), false, address);
  }
});

test('IPでない文字列は通らない', () => {
  for (const address of ['', 'example.com', '999.1.1.1', 'gggg::1']) {
    assert.equal(isPublicAddress(address), false, address);
  }
});
