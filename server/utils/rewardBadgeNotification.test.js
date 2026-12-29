'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const { TENURE_REWARD_ID } = require('./rewardBadgeState');
const { checkOwnTenureNotification } = require('./rewardBadgeNotification');

const created_at = '2025-01-01T00:00:00Z';
const user = { id: 1, created_at };
const revoked = [{ revoked_reward: TENURE_REWARD_ID }];

function setup(t) {
  const db = new InMemoryAdapter();
  db.rewardBadgeNotificationEpoch = new Date(created_at);
  const record = t.mock.method(db, 'recordTenureBadgeNotification');
  return { db, record };
}

test('継続バッジは同じ月の記録を省き、翌月にもう一度通知する', async (t) => {
  const { db, record } = setup(t);
  const now = t.mock.method(Date, 'now', () => Date.UTC(2025, 1, 1));
  await checkOwnTenureNotification(db, user);
  await checkOwnTenureNotification(db, { ...user });
  assert.equal(record.mock.callCount(), 1);
  assert.deepEqual(db.notifications.get(user.id).map(n => n.target.badge.months), [1]);

  now.mock.mockImplementation(() => Date.UTC(2025, 2, 1));
  await checkOwnTenureNotification(db, user);
  assert.equal(record.mock.callCount(), 2);
  assert.deepEqual(db.notifications.get(user.id).map(n => n.target.badge.months), [1, 2]);
});

test('取消済み、アカウント操作中、有効化時に達成済みの月は記録しない', async (t) => {
  const { db, record } = setup(t);
  t.mock.method(Date, 'now', () => Date.UTC(2025, 2, 1));
  await checkOwnTenureNotification(db, { ...user, reward_badges: revoked });
  await checkOwnTenureNotification(db, { ...user, account_operation: 'delete' });
  db.rewardBadgeNotificationEpoch = new Date('2025-03-01T00:00:00Z');
  await checkOwnTenureNotification(db, user);
  assert.equal(record.mock.callCount(), 0);
  assert.equal(db.notifications.size, 0);
});

test('記録が見送られた月はキャッシュせず再確認する', async (t) => {
  const { db, record } = setup(t);
  t.mock.method(Date, 'now', () => Date.UTC(2025, 1, 1));
  record.mock.mockImplementationOnce(async () => false);
  await checkOwnTenureNotification(db, user);
  await checkOwnTenureNotification(db, user);
  assert.equal(record.mock.callCount(), 2);
  await checkOwnTenureNotification(db, user);
  assert.equal(record.mock.callCount(), 2);
});

test('記録に失敗した月は再試行し、記録済みの月はDBとユーザーごとに判定する', async (t) => {
  t.mock.method(Date, 'now', () => Date.UTC(2025, 1, 1));
  const { db, record } = setup(t);
  record.mock.mockImplementationOnce(async () => { throw new Error('write failed'); });
  await assert.rejects(checkOwnTenureNotification(db, user), /write failed/);
  await checkOwnTenureNotification(db, user);
  await checkOwnTenureNotification(db, { ...user, id: 2 });
  assert.equal(record.mock.callCount(), 3);
  assert.equal(db.notifications.size, 2);

  const other = setup(t);
  await checkOwnTenureNotification(other.db, user);
  assert.equal(other.record.mock.callCount(), 1);
});

const pgModule = process.env.NYAITTER_TEST_PGLITE_MODULE;
test('Postgres は同じ月以前なら行をロックせず、未通知の月だけ記録する', { skip: !pgModule }, async (t) => {
  const { PGlite } = require(pgModule);
  const { methods } = require('../adapters/database/postgres/sections/notifications');
  const pg = new PGlite();
  t.after(() => pg.close());
  await pg.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, reward_badges JSONB DEFAULT '[]');
    CREATE TABLE notifications (user_id INTEGER, type TEXT, message TEXT, target JSONB);
    INSERT INTO users (id) VALUES (1), (2);
  `);
  await pg.exec(readFileSync(join(__dirname, '../migrations/108_reward_badge_notifications.sql'), 'utf8'));
  await pg.query('UPDATE users SET reward_badges = $1 WHERE id = 2', [JSON.stringify(revoked)]);
  const record = (id, months) => methods.recordTenureBadgeNotification.call({ pool: pg }, id, {
    id: TENURE_REWARD_ID, name: `${months} Months with Nyaitter`, months,
  });
  const locks = async () => (await pg.query(`
    SELECT u.xmax::text AS user_lock, p.xmax::text AS progress_lock
    FROM users u JOIN reward_tenure_notification_progress p ON p.user_id = u.id
  `)).rows;
  await record(1, 2);
  const before = await locks();
  await record(1, 2);
  await record(1, 1);
  assert.deepEqual(await locks(), before);
  await record(1, 3);
  await record(2, 2);
  assert.deepEqual((await pg.query('SELECT * FROM reward_tenure_notification_progress')).rows,
    [{ user_id: 1, months: 3 }]);
  const { rows } = await pg.query('SELECT * FROM notifications ORDER BY message');
  assert.deepEqual(rows, [2, 3].map(months => ({
    user_id: 1, type: 'badge_earned', message: `「${months} Months with Nyaitter」を獲得しました!`,
    target: {
      kind: 'route', value: '#settings/profile/badges?badge=reward%3Amonths_with_nyaitter',
      badge: { id: TENURE_REWARD_ID, name: `${months} Months with Nyaitter`, months },
    },
  })));
});
