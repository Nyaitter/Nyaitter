'use strict';

// countPushSubscriptions が getPushSubscriptions の件数と一致することの回帰テスト。
// /push/config は件数だけが必要で、全件取得すると鍵素材まで読み出してしまう。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const InMemoryAdapter = require('./InMemoryAdapter');

function subscription(endpoint) {
  return { endpoint, expirationTime: null, keys: { p256dh: 'p'.repeat(88), auth: 'a'.repeat(24) } };
}

test('countPushSubscriptions は登録・削除に追随する', async () => {
  const db = new InMemoryAdapter();
  db.users.set(1, { id: 1, name: 'u1' });
  assert.equal(await db.countPushSubscriptions(1), 0);
  assert.equal(await db.countPushSubscriptions(999), 0);

  await db.upsertPushSubscription(1, subscription('https://push.example.invalid/1'));
  await db.upsertPushSubscription(1, subscription('https://push.example.invalid/2'));
  await db.upsertPushSubscription(1, subscription('https://push.example.invalid/1'));
  assert.equal(await db.countPushSubscriptions(1), 2);
  assert.equal(await db.countPushSubscriptions(1), (await db.getPushSubscriptions(1)).length);

  await db.deletePushSubscription(1, 'https://push.example.invalid/1');
  assert.equal(await db.countPushSubscriptions(1), 1);
});
