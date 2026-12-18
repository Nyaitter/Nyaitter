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

const mentionTo = (sender, recipient, postId = 1) => ({
  userId: recipient, type: 'mention', fromUserId: sender, target: { kind: 'post', id: postId },
});

function fixture() {
  const records = [];
  const db = {
    async getUsersBlockListsByIds(ids) { return ids.map(id => ({ id })); },
    async getUserById(id) { return { id }; },
    async findMuterIds() { return []; },
    async createNotification(item) { records.push(item); return item; },
  };
  return { db, records };
}

test('preflight exception allows later retry but suppresses concurrent duplicates', async () => {
  const { db, records } = fixture();
  const item = mentionTo(1011, 1012);
  const pending = Promise.withResolvers();
  db.getUserById = () => pending.promise;
  const first = createNotificationIfAllowed(db, item);
  const failed = assert.rejects(first, /profile temporarily unavailable/);
  assert.equal(await createNotificationIfAllowed(db, item), null);
  pending.reject(new Error('profile temporarily unavailable'));
  await failed;
  assert.deepEqual(records, []);

  db.getUserById = async id => ({ id });
  assert.deepEqual(await Promise.all([
    createNotificationIfAllowed(db, item), createNotificationIfAllowed(db, item),
  ]), [item, null]);
  assert.deepEqual(records, [item]);
});

test('batch preflight exception releases unwritten claims, not prior claims or resolved denials', async () => {
  const { db, records } = fixture();
  const old = mentionTo(1021, 1022);
  const first = mentionTo(1021, 1023);
  const blocked = mentionTo(1021, 1024);
  const last = mentionTo(1025, 1026);
  let unavailable = true;
  db.getUsersBlockListsByIds = async ids => ids.map(id => ({ id, block: unavailable && id === 1024 ? [1021] : [] }));
  db.getUserById = async id => {
    if (unavailable && id === 1025) throw new Error('second sender temporarily unavailable');
    return { id };
  };
  assert.equal(await createNotificationIfAllowed(db, old), old);
  const batch = [old, first, blocked, last, first];
  await assert.rejects(createNotificationsIfAllowed(db, batch), /second sender temporarily unavailable/);
  assert.deepEqual(records, [old]);

  unavailable = false;
  assert.deepEqual(await createNotificationsIfAllowed(db, batch), [null, first, null, last, null]);
  assert.deepEqual(records, [old, first, last]);
});

test('a failed old preflight cannot release a newer reservation for its key', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (const batchFirst of [false, true]) {
    const { db, records } = fixture();
    const item = mentionTo(1031, 1032, batchFirst ? 2 : 1);
    const pending = Promise.withResolvers();
    db.getUserById = () => pending.promise;
    const first = batchFirst
      ? createNotificationsIfAllowed(db, [item])
      : createNotificationIfAllowed(db, item);
    const failed = assert.rejects(first, /late preflight failure/);
    now += 10 * 60 * 1000;
    db.getUserById = async id => ({ id });
    assert.equal(await createNotificationIfAllowed(db, item), item);
    pending.reject(new Error('late preflight failure'));
    await failed;
    assert.deepEqual(await createNotificationsIfAllowed(db, [item]), [null]);
    assert.deepEqual(records, [item]);
  }
});

test('storage response loss does not release suppression or attempt a second write', async t => {
  t.mock.method(console, 'warn', () => {});
  for (const batchFirst of [false, true]) {
    const { db, records } = fixture();
    const item = mentionTo(1041, 1042, batchFirst ? 2 : 1);
    db.createNotification = async value => {
      records.push(value);
      throw new Error('storage reply lost');
    };
    if (batchFirst) {
      assert.deepEqual(await createNotificationsIfAllowed(db, [item]), [null]);
    } else {
      await assert.rejects(createNotificationIfAllowed(db, item), /storage reply lost/);
    }
    assert.deepEqual(await createNotificationsIfAllowed(db, [item]), [null]);
    assert.equal(await createNotificationIfAllowed(db, item), null);
    assert.deepEqual(records, [item]);
  }
});

test('normal client notification can retry after a preflight read fails before PostgreSQL write', {
  skip: !Number(process.env.NYAITTER_TEST_PG_PORT),
}, async t => {
  const express = require('express');
  const { Client } = require('pg');
  const PostgresAdapter = require('../adapters/database/postgres/PostgresAdapter');
  const SessionManager = require('./auth/SessionManager');
  const router = require('../routes/notifications');

  const pg = new Client({ host: '127.0.0.1', port: Number(process.env.NYAITTER_TEST_PG_PORT), user: 'test', database: 'postgres' });
  await pg.connect();
  t.after(() => pg.end());
  await pg.query(`CREATE TEMP TABLE notifications (
    id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, user_id integer NOT NULL,
    type text NOT NULL, from_user_id integer, post_id integer, target jsonb, message text,
    read boolean, clicked boolean, created_at timestamptz, actors jsonb, actor_count integer
  )`);
  const persistence = new PostgresAdapter();
  persistence.pool = pg;
  const db = new InMemoryAdapter();
  db.createNotification = persistence.createNotification.bind(persistence);
  const sender = await db.createUser({ name: 'DM host' });
  const invited = await db.createUser({ name: 'Pending invitee' });
  const dm = await db.createGroupDm({ hostId: sender.id, member: [sender.id, invited.id], accepted: [sender.id] });
  const { token } = await new SessionManager({ dbAdapter: db }).createSession(sender.id, {});

  let unavailable = true;
  for (const method of ['getUsersBlockListsByIds', 'getUsersByIds', 'getUserById']) {
    const load = db[method]?.bind(db);
    if (!load) continue;
    db[method] = async (ids, ...rest) => {
      if (unavailable && (Array.isArray(ids) ? ids.includes(invited.id) : ids === invited.id)) {
        throw new Error('test preflight read failed before store');
      }
      return load(ids, ...rest);
    };
  }
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('/notifications', router);
  const server = await new Promise(resolve => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  t.mock.method(console, 'error', () => {});
  const send = async () => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/notifications`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ recipient_id: invited.id, type: 'dm_invite', target: { kind: 'dm', id: dm.id } }),
    });
    return { status: res.status, body: await res.json() };
  };
  const count = async () => (await pg.query('SELECT count(*)::integer AS n FROM notifications')).rows[0].n;
  assert.deepEqual(await send(), { status: 500, body: { error: '通知の作成に失敗しました' } });
  assert.equal(await count(), 0);

  unavailable = false;
  const response = await send();
  assert.equal(response.status, 200);
  assert.equal(response.body.notification?.type, 'dm_invite');
  assert.equal(await count(), 1);
  assert.deepEqual(await send(), { status: 200, body: { success: true, notification: null } });
  assert.equal(await count(), 1);
});

test('一括作成に対応するアダプタでは作成フェーズを1回の呼び出しにまとめる', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const calls = [];
  const db = {
    async getUsersBlockListsByIds(ids) { return ids.map(id => ({ id })); },
    async getUserById(id) { return { id }; },
    async findMuterIds() { return []; },
    async createNotifications(list) {
      calls.push(list.map((item) => item.userId));
      return list.map((item, i) => (i === 1 ? null : { ...item, id: 100 + i }));
    },
    async createNotification(item) { throw new Error('must not fall back to single creates'); },
  };
  const batch = [
    mentionTo(2011, 2012),
    mentionTo(2011, 2013),
    mentionTo(2011, 2014),
  ];
  const created = await createNotificationsIfAllowed(db, batch, { bypassBlockCheck: true });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], [2012, 2013, 2014]);
  assert.equal(created[0]?.id, 100);
  assert.equal(created[1], null);
  assert.equal(created[2]?.id, 102);

  // 抑制済みの件はバッチ呼び出しへ渡さない。
  calls.length = 0;
  assert.deepEqual(await createNotificationsIfAllowed(db, [batch[0], mentionTo(2011, 2015)], { bypassBlockCheck: true }),
    [null, { ...mentionTo(2011, 2015), id: 100 }]);
  assert.deepEqual(calls, [[2015]]);
});

test('一括作成の呼び出し自体が失敗しても1件ずつの再書き込みはしない', async (t) => {
  t.mock.method(console, 'warn', () => {});
  let batchCalls = 0;
  const db = {
    async createNotifications() { batchCalls += 1; throw new Error('batch unavailable'); },
    async createNotification(item) { throw new Error('must not retry single creates'); },
  };
  const batch = [mentionTo(2021, 2022), mentionTo(2021, 2023)];
  assert.deepEqual(await createNotificationsIfAllowed(db, batch, { bypassBlockCheck: true }), [null, null]);
  assert.equal(batchCalls, 1);
});
