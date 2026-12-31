'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const { Pool } = require('pg');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const PostgresAdapter = require('../adapters/database/postgres/PostgresAdapter');
const D1Adapter = require('../adapters/database/d1/D1Adapter');
const SessionManager = require('../services/auth/SessionManager');
const router = require('./notifications');

async function fixture(t, db) {
  const owner = await db.createUser({ name: 'viewer' });
  const { token } = await new SessionManager({ dbAdapter: db }).createSession(owner.id, {});
  const app = express();
  const updates = [];
  app.locals.dbAdapter = db;
  app.locals.realtime = {
    publishNotificationUnreadCount: async (userId, _, count) => updates.push([userId, count]),
  };
  app.use(express.json());
  app.use('/notifications', router);
  const server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const click = async id => {
    const result = await fetch(`http://127.0.0.1:${server.address().port}/notifications/${id}/clicked`, {
      method: 'PUT', headers: { authorization: `Bearer ${token}` },
    });
    return { status: result.status, body: await result.json() };
  };
  const request = async (path, options = {}) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/notifications${path}`, {
      ...options, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    });
    return { status: response.status, body: await response.json() };
  };
  return { owner, updates, click, request };
}

test('opening a notification twice marks both flags without double-counting', async t => {
  const db = new InMemoryAdapter();
  const { owner, updates, click } = await fixture(t, db);
  const first = await db.createNotification({ userId: owner.id, type: 'admin_notice' });
  await db.createNotification({ userId: owner.id, type: 'admin_notice' });
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await click(first.id), {
      status: 200, body: { success: true, read: true, clicked: true, notification_unread_count: 1 },
    });
    const row = await db.getNotificationById(first.id);
    assert.equal(row.read, true);
    assert.equal(row.clicked, true);
  }
  assert.deepEqual(updates, [[owner.id, 1], [owner.id, 1]]);
});

test('全件取得した既読一覧は未読照会を省き、絞り込み中は全体の件数を返す', async (t) => {
  const db = new InMemoryAdapter();
  const { owner, request } = await fixture(t, db);
  const muted = await db.createUser({ name: 'muted' });
  await db.toggleMute(owner.id, muted.id);
  const count = t.mock.method(db, 'getUnreadNotificationCount');
  const read = await db.createNotification({ userId: owner.id, type: 'admin_notice' });
  await db.markNotificationAsRead(read.id);
  await db.createNotification({ userId: owner.id, fromUserId: muted.id, type: 'mention' });
  await db.createNotification({ userId: muted.id, type: 'admin_notice' });

  const complete = await request('/?grouped=true');
  assert.equal(complete.status, 200);
  assert.deepEqual(complete.body.notifications.map((notification) => notification.id), [read.id]);
  assert.equal(complete.body.notification_unread_count, 0);
  assert.equal(count.mock.callCount(), 0);

  const unread = await db.createNotification({ userId: owner.id, type: 'mention' });
  const filtered = await request('/?types=admin_notice');
  assert.equal(filtered.status, 200);
  assert.deepEqual(filtered.body.notifications.map((notification) => notification.id), [read.id]);
  assert.equal(filtered.body.notification_unread_count, 1);
  const partial = await request('/?limit=1');
  assert.equal(partial.status, 200);
  assert.ok(partial.body.next_cursor);
  assert.deepEqual(partial.body.notifications.map((notification) => notification.id), [unread.id]);
  const tail = await request(`/?cursor=${encodeURIComponent(partial.body.next_cursor)}`);
  assert.equal(tail.status, 200);
  assert.equal(tail.body.notification_unread_count, 1);
  assert.equal(count.mock.callCount(), 3);
});

test('D1 clicks remain compatible with the existing Worker API', async () => {
  const db = Object.create(D1Adapter.prototype);
  const paths = [];
  db._write = async path => { paths.push(path); return { success: true }; };
  await db.markNotificationAsReadAndClicked(31);
  assert.deepEqual(paths.sort(), ['/notifications/31/click', '/notifications/31/read']);
});

const port = Number(process.env.NYAITTER_TEST_PG_PORT);
test('PostgreSQL notification click is one atomic write, also on failure or retry', { skip: !port }, async t => {
  // Use one isolated database session: the fixture only creates temporary tables.
  const pool = new Pool({ host: '127.0.0.1', port, user: 'test', database: 'postgres', max: 1 });
  const client = await pool.connect();
  t.after(async () => { client.release(); await pool.end(); });
  const pg = new PostgresAdapter();
  const writes = [];
  pg.pool = {
    query: async (sql, params) => {
      const r = await client.query(sql, params);
      if (/^UPDATE notifications/i.test(sql.trim())) writes.push(r.rowCount);
      return r;
    },
  };
  // Session middleware uses the in-memory test account; notifications use the real adapter/SQL.
  const db = new InMemoryAdapter();
  for (const method of ['getNotificationById', 'getUnreadNotificationCount', 'markNotificationAsRead',
    'markNotificationAsClicked', 'markNotificationAsReadAndClicked']) {
    if (typeof pg[method] === 'function') db[method] = pg[method].bind(pg);
  }
  const { owner, updates, click } = await fixture(t, db);
  await client.query(`CREATE TEMP TABLE notifications (
    id int PRIMARY KEY, user_id int, from_user_id int, read boolean, clicked boolean,
    created_at timestamptz DEFAULT now(), CHECK (id != 2 OR clicked = false)
  ); CREATE TEMP TABLE user_mutes (user_id int, muted_user_id int)`);
  await client.query('INSERT INTO notifications (id,user_id,read,clicked) VALUES (1,$1,false,false),(2,$1,false,false)', [owner.id]);
  const state = async id => (await client.query('SELECT read,clicked,created_at FROM notifications WHERE id=$1', [id])).rows[0];
  const before = await state(2);
  assert.equal((await click(2)).status, 500);
  assert.deepEqual(await state(2), before, 'failed click must not partially mark the notification read');
  assert.deepEqual(updates, []);

  writes.length = 0;
  const opened = { status: 200, body: { success: true, read: true, clicked: true, notification_unread_count: 1 } };
  const beforeOpen = await state(1);
  assert.deepEqual(await click(1), opened);
  assert.deepEqual(await state(1), { ...beforeOpen, read: true, clicked: true });
  assert.deepEqual(writes, [1]);
  assert.deepEqual(await click(1), opened);
  assert.deepEqual(writes, [1, 0], 'an already-opened notification should not rewrite the row');
  assert.deepEqual(updates, [[owner.id, 1], [owner.id, 1]]);
});

test('通知 API は対象・種別・時間でまとめ、グループの通知だけを既読にする', async t => {
  const db = new InMemoryAdapter();
  const { owner, request, updates } = await fixture(t, db);
  const [first, second] = await Promise.all(['first', 'second'].map(name => db.createUser({ name })));
  const add = (type, fromUserId, postId, time, userId = owner.id) => db.createNotification({
    userId, type, fromUserId, postId, createdAt: `2026-01-01T${time}:00.000Z`,
  });
  const old = await add('repost', first.id, 20, '09:00');
  const early = await add('repost', first.id, 20, '11:00');
  const otherTarget = await add('repost', first.id, 21, '11:01');
  const like = await add('like', first.id, 20, '11:02');
  await add('like', second.id, 20, '11:03');
  const latest = await add('repost', second.id, 20, '11:10');
  const foreign = await add('repost', second.id, 20, '11:11', first.id);

  const regular = await request('/');
  assert.deepEqual(regular.body.notifications.map(n => n.id), [latest.id, like.id, otherTarget.id, early.id, old.id]);
  const grouped = await request('/?grouped=true');
  assert.equal(grouped.status, 200);
  assert.deepEqual(grouped.body.notifications.map(n => n.id), [latest.id, like.id, otherTarget.id, old.id]);
  const [group, likes] = grouped.body.notifications;
  assert.deepEqual(group.notification_ids, [latest.id, early.id]);
  assert.deepEqual(group.actors.map(actor => actor.id), [second.id, first.id]);
  assert.equal(group.actor_count, 2);
  assert.equal(group.unread_count, 2);
  assert.equal(group.latest_at, latest.created_at);
  assert.equal(likes.actor_count, 2);
  assert.equal(likes.unread_count, 1);

  const read = ids => request('/read-group', { method: 'PUT', body: JSON.stringify({ notification_ids: ids }) });
  assert.equal((await read(['1'])).status, 400);
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await read([...group.notification_ids, foreign.id]), {
      status: 200, body: { success: true, notification_unread_count: 3 },
    });
  }
  assert.deepEqual(updates, [[owner.id, 3], [owner.id, 3]]);
  assert.equal((await db.getNotificationById(foreign.id)).read, false);
  const refreshed = (await request('/?grouped=true')).body.notifications[0];
  assert.equal(refreshed.read, true);
  assert.equal(refreshed.clicked, false);
  assert.equal(refreshed.unread_count, 0);
});

test('フォロー通知をまとめてもカーソルで通知を欠けなく取得できる', async t => {
  const db = new InMemoryAdapter();
  const { owner, request } = await fixture(t, db);
  const [first, second] = await Promise.all(['first', 'second'].map(name => db.createUser({ name })));
  const old = await db.createNotification({
    userId: owner.id, type: 'follow', fromUserId: first.id, createdAt: '2026-01-01T08:00:00Z',
  });
  const recent = await db.createNotification({
    userId: owner.id, type: 'follow', fromUserId: first.id, createdAt: '2026-01-01T10:00:00Z',
  });
  const latest = await db.createNotification({
    userId: owner.id, type: 'follow', fromUserId: second.id, createdAt: '2026-01-01T10:01:00Z',
    target: { kind: 'user', id: owner.id },
  });
  const { body: page } = await request('/?grouped=true&limit=2');
  assert.deepEqual(page.notifications.map(n => n.notification_ids), [[latest.id, recent.id]]);
  assert.equal(page.has_more, true);
  const { body: next } = await request(`/?grouped=true&limit=2&cursor=${encodeURIComponent(page.next_cursor)}`);
  assert.deepEqual(next.notifications.map(n => n.notification_ids), [[old.id]]);
  assert.equal(next.has_more, false);
});

test('PostgreSQL のグループ既読は通知の宛先で絞る', { skip: !port }, async t => {
  const pool = new Pool({ host: '127.0.0.1', port, user: 'test', database: 'postgres', max: 1 });
  t.after(() => pool.end());
  const db = new PostgresAdapter();
  db.pool = pool;
  await pool.query(`CREATE TEMP TABLE notifications (id bigint PRIMARY KEY, user_id bigint, read boolean);
    INSERT INTO notifications VALUES (1, 10, false), (2, 20, false), (3, 10, false)`);
  await db.markNotificationsAsReadByIds(10, [1, 2]);
  await db.markNotificationsAsReadByIds(10, [1, 2]);
  assert.deepEqual((await pool.query('SELECT read FROM notifications ORDER BY id')).rows.map(row => row.read),
    [true, false, false]);
});
