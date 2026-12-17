'use strict';

// クライアントが直接作成できる通知種別は、同じ相手からの同じ内容を
// 抑制窓の間は一度だけ作成することへの回帰テスト。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const { createNotificationIfAllowed, createNotificationsIfAllowed } = require('./NotificationDeliveryService');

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

test('通知の一括作成は並行数を制限し、完了順が違っても入力順で返す', async (t) => {
  const ids = [1, 2, 3, 4];
  const pending = ids.map(() => Promise.withResolvers());
  const started = [];
  const db = {
    async createNotification({ userId }) {
      started.push(userId);
      return pending[userId - 1].promise;
    },
  };
  t.mock.method(console, 'warn', () => {});
  const tick = () => new Promise((resolve) => setImmediate(resolve));

  const batch = createNotificationsIfAllowed(db, ids.map((userId) => ({
    userId, type: 'poll_ended', fromUserId: null,
  })), { concurrency: 2 });

  assert.deepEqual(started, [1, 2]);
  pending[1].resolve({ id: 20 });
  await tick();
  assert.deepEqual(started, [1, 2, 3]);
  pending[2].reject(new Error('unavailable'));
  await tick();
  assert.deepEqual(started, [1, 2, 3, 4]);
  pending[3].resolve({ id: 40 });
  pending[0].resolve({ id: 10 });

  assert.deepEqual(await batch, [{ id: 10 }, { id: 20 }, null, { id: 40 }]);
});
