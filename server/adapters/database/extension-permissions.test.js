'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { randomUUID } = require('node:crypto');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const D1Adapter = require('./d1/D1Adapter');
const PostgresAdapter = require('./postgres/PostgresAdapter');

const fixture = `
  CREATE TABLE users (id INTEGER PRIMARY KEY, account_operation TEXT, shadow BOOLEAN DEFAULT FALSE,
    "freeze" TEXT, settings JSONB);
  CREATE TABLE posts (user_id INTEGER, scheduled_at TEXT, lock BOOLEAN DEFAULT FALSE,
    group_id TEXT, reply_to INTEGER, repost_to INTEGER);
  INSERT INTO users (id) VALUES (123), (456);
  INSERT INTO posts (user_id) VALUES (123);
`;
const sql = name => readFileSync(join(__dirname, name), 'utf8');

async function exercise(db, read) {
  const badge = { id: 'reward:custom:events:launch', name: '記念', keyId: 'event-issuer', summary: '参加の記念', flavor: 'よくできました' };
  assert.equal((await db.createExtensionBadge(badge)).name, badge.name);
  assert.equal((await db.createExtensionBadge({ ...badge, keyId: 'new-key' })).name, badge.name);
  assert.equal(await db.createExtensionBadge({ ...badge, name: '別のバッジ' }), null);
  assert.equal((await read('SELECT created_by FROM extension_badges'))[0].created_by, badge.keyId);
  const grant = { id: badge.id, userId: 123, keyId: 'event-granter' };
  assert.equal(await db.grantExtensionBadge({ ...grant, userId: 999 }), false);
  assert.equal(await db.grantExtensionBadge({ ...grant, id: 'unknown' }), false);
  const replies = await Promise.all(Array.from({ length: 4 }, () => db.grantExtensionBadge(grant)));
  assert.ok(replies.every(result => result === true));
  const audit = await read('SELECT badge_id, user_id, granted_by FROM extension_badge_grants');
  assert.equal(audit.length, 1);
  assert.deepEqual({ ...audit[0] }, { badge_id: badge.id, user_id: 123, granted_by: grant.keyId });
  const raw = (await read('SELECT reward_badges FROM users WHERE id = 123'))[0].reward_badges;
  assert.deepEqual(typeof raw === 'string' ? JSON.parse(raw) : raw,
    ['reward:first_post', { id: badge.id, type: 'reward', name: badge.name, summary: badge.summary, flavor: badge.flavor }]);
  const row = { id: randomUUID(), user_id: 123, provider: 'email', actor: 'extension:test',
    access_token_id: null, expires_at: new Date(Date.now() + 60000).toISOString() };
  await db.createExtensionLinkRequest(row);
  assert.equal(await db.getExtensionLinkRequest(row.id, 456), null);
  assert.equal((await db.getExtensionLinkRequest(row.id, 123)).actor, row.actor);
  assert.equal(await db.consumeExtensionLinkRequest(row.id, 456), false);
  const claimed = await Promise.all([db.consumeExtensionLinkRequest(row.id, 123), db.consumeExtensionLinkRequest(row.id, 123)]);
  assert.deepEqual(claimed.sort(), [false, true]);
  assert.equal(await db.getExtensionLinkRequest(row.id, 123), null);
  await db.releaseExtensionLinkRequest(row.id, 123);
  assert.equal(await db.consumeExtensionLinkRequest(row.id, 123), true);
  const expired = { ...row, id: randomUUID(), expires_at: new Date(0).toISOString() };
  await db.createExtensionLinkRequest(expired);
  assert.equal(await db.getExtensionLinkRequest(expired.id, 123), null);
  assert.equal(await db.consumeExtensionLinkRequest(expired.id, 123), false);
}

test('D1: 既存実績とカスタム実績を保持し、承認は本人のみ一度', async t => {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  sqlite.exec(fixture);
  sqlite.exec(sql('../../../workers/d1-proxy/migrations/0061_account_badges.sql'));
  sqlite.exec(sql('../../../workers/d1-proxy/migrations/0063_extension_permissions.sql'));
  sqlite.exec(sql('../../../workers/d1-proxy/migrations/0066_badge_details.sql'));
  const worker = (await import('../../../workers/d1-proxy/src/index.js')).default;
  const env = {
    AUTH_TOKEN: 'fixture',
    DB: { prepare(statement) {
      const stmt = sqlite.prepare(statement);
      return { bind(...args) {
        return {
          first: async () => stmt.get(...args) || null,
          run: async () => ({ meta: stmt.run(...args) }),
        };
      } };
    } },
  };
  const db = new D1Adapter({
    workerUrl: 'https://d1.test', authToken: env.AUTH_TOKEN,
    fetch: (url, opts) => worker.fetch(new Request(url, opts), env, {}),
  });
  await db.connect();
  t.after(() => db.disconnect());
  await exercise(db, query => sqlite.prepare(query).all());
});

const port = Number(process.env.NYAITTER_TEST_PG_PORT);
test('PostgreSQL: 既存実績とカスタム実績を保持し、承認は本人のみ一度',
  { skip: !port }, async t => {
    const { Pool } = require('pg');
    const db = new PostgresAdapter();
    const schema = 'permissions_' + randomUUID().replaceAll('-', '');
    db.pool = new Pool({ host: '127.0.0.1', port, user: 'test', database: 'postgres', options: '-c search_path=' + schema });
    await db.pool.query('CREATE SCHEMA ' + schema);
    t.after(async () => {
      try { await db.pool.query('DROP SCHEMA ' + schema + ' CASCADE'); }
      finally { await db.pool.end(); }
    });
    await db.pool.query(fixture);
    await db.pool.query(sql('../../migrations/104_account_badges.sql'));
    await db.pool.query(sql('../../migrations/106_extension_permissions.sql'));
    await db.pool.query(sql('../../migrations/109_badge_details.sql'));
    await exercise(db, async query => (await db.pool.query(query)).rows);
  });
