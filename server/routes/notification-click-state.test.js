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
  return { owner, updates, click };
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
