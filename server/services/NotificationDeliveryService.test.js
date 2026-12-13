'use strict';

// クライアントが直接作成できる通知種別は、同じ相手からの同じ内容を
// 抑制窓の間は一度だけ作成することへの回帰テスト。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const { createNotificationIfAllowed } = require('./NotificationDeliveryService');

test('クライアント作成通知の繰り返しは抑制窓の間は一度だけ作成される', async () => {
  const db = new InMemoryAdapter();
  const sender = await db.createUser({ scid: 'c9sender', name: 'C9Sender', auth_provider: 'scratch' });
  const recipient = await db.createUser({ scid: 'c9recipient', name: 'C9Recipient', auth_provider: 'scratch' });

  for (const type of ['mention', 'dm_invite', 'dm_removed', 'dm_host_transfer', 'like']) {
    const data = {
      userId: recipient.id,
      type,
      fromUserId: sender.id,
      target: { kind: 'post', id: 1 },
      message: `test ${type}`,
    };
    const first = await createNotificationIfAllowed(db, data);
    assert.ok(first, `${type} の1回目は作成される`);
    const second = await createNotificationIfAllowed(db, data);
    assert.equal(second, null, `${type} の2回目は抑制される`);
  }

  // 文面が変われば別物として作成される。
  const changed = await createNotificationIfAllowed(db, {
    userId: recipient.id,
    type: 'mention',
    fromUserId: sender.id,
    target: { kind: 'post', id: 1 },
    message: 'test mention changed',
  });
  assert.ok(changed, '文面が変われば作成される');
});
