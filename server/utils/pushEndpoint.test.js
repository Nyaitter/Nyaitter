'use strict';

// pushAgentCache の件数上限の回帰テスト。上限を超えた分は古いホストから
// 落とされ、上限内のホストは TTL 内なら再解決されないこと。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const dns = require('node:dns').promises;
const https = require('node:https');
const { resolvePushEndpointAgent } = require('./pushEndpoint');

test('push agent cache は上限を超えた古いホストを落とす', async () => {
  const originalLookup = dns.lookup;
  const lookupCounts = new Map();
  dns.lookup = async (hostname) => {
    lookupCounts.set(hostname, (lookupCounts.get(hostname) || 0) + 1);
    return [{ address: '93.184.216.34', family: 4 }];
  };
  try {
    const total = 300;
    for (let i = 0; i < total; i += 1) {
      const agent = await resolvePushEndpointAgent(`https://push-${i}.example.com/notify`);
      assert.ok(agent instanceof https.Agent);
    }
    // 最も古いホストは上限超過で落とされ、再解決される。
    await resolvePushEndpointAgent('https://push-0.example.com/notify');
    assert.equal(lookupCounts.get('push-0.example.com'), 2);
    // 直近のホストはキャッシュに残り、再解決されない。
    await resolvePushEndpointAgent(`https://push-${total - 1}.example.com/notify`);
    assert.equal(lookupCounts.get(`push-${total - 1}.example.com`), 1);
  } finally {
    dns.lookup = originalLookup;
  }
});
