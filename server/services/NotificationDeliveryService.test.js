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

test('重複通知を照会せず、新しい通知にだけ元の配信条件を適用する', async () => {
  const checked = [], created = [];
  const db = {
    async getUsersBlockListsByIds(ids) {
      checked.push(['block', ...ids]);
      return ids.map(id => ({ id, block: id === 814 ? [801] : [] }));
    },
    async findMuterIds(sender, ids) {
      checked.push(['mute', sender, ...ids]);
      return ids.filter(id => id === 813);
    },
    async getUserById(id) { checked.push(['sender', id]); return { id, shadow: true }; },
    async isFollowing(to, from) { checked.push(['follow', to, from]); return to !== 815; },
    async createNotification(n) { created.push(n); return n; },
  };
  const mention = (to, id = 501) => ({ userId: to, type: 'mention', fromUserId: 801, target: { kind: 'post', id } });
  const old = mention(811);
  await createNotificationsIfAllowed(db, [old]);
  checked.length = 0;
  assert.deepEqual(await createNotificationsIfAllowed(db, [old, old]), [null, null]);
  assert.deepEqual(checked, []);

  const fresh = mention(812), newPost = mention(811, 502);
  const mixed = [old, fresh, fresh, mention(813), mention(814), mention(815), newPost];
  assert.deepEqual(await createNotificationsIfAllowed(db, mixed), [null, fresh, null, null, null, null, newPost]);
  assert.deepEqual(checked.filter(([what]) => what === 'follow').map(([, to]) => to), [812, 813, 814, 815, 811]);
  assert.deepEqual(created, [old, fresh, newPost]);
});

test('並行した再送は元の通知を待たず、配信条件も重ねて照会しない', async () => {
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const ids = [], writes = [];
  const db = {
    async getUserById(id) { ids.push(id); started.resolve(); await release.promise; return { id }; },
    async getUsersBlockListsByIds(list) { return list.map(id => ({ id })); },
    async findMuterIds() { return []; },
    async createNotification(n) { writes.push(n); return n; },
  };
  const one = { userId: 856, fromUserId: 855, type: 'mention', target: { kind: 'post', id: 333 } };
  const first = createNotificationsIfAllowed(db, [one]);
  await started.promise;
  const second = createNotificationsIfAllowed(db, [one]);
  // 未解放の初回と同じDB照会を開始していないことを検証する。
  try { assert.deepEqual(ids, [855]); } finally { release.resolve(); }
  assert.deepEqual(await first, [one]);
  assert.deepEqual(await second, [null]);
  assert.deepEqual(writes, [one]);
});

test('一括通知を再送しても抑制窓の期限は延びない', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const value = { userId: 999, fromUserId: 998, type: 'mention', target: { kind: 'post', id: 992 } };
  const db = { async createNotification(n) { return n; } };
  const send = () => createNotificationsIfAllowed(db, [value], { bypassBlockCheck: true });
  assert.deepEqual(await send(), [value]);
  now += 10 * 60 * 1000 - 1;
  assert.deepEqual(await send(), [null]);
  now += 1;
  assert.deepEqual(await send(), [value]);
});
