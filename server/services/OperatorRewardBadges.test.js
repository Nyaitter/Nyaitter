'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createCommandHandler } = require('../utils/operatorControl');
const { badgeFields, awardPublishedPost } = require('../utils/accountBadges');
const { TENURE_REWARD_ID, isRewardRevoked } = require('../utils/rewardBadgeState');
const { NYAX_USER_BADGE } = require('../utils/nyaxUserBadge');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const D1Adapter = require('../adapters/database/d1/D1Adapter');
const config = require('../config');

const POSTER = 'reward:first_post';
const custom = { id: 'reward:custom:events:launch', name: '参加賞', keyId: 'fixture-key' };
const actor = typeof process.getuid === 'function' ? 'local_operator:uid:' + process.getuid() : 'local_operator';
const handlers = db => createCommandHandler({ dbAdapter: db });

function call(handle, userId, operation, badge, apply = false) {
  return handle({ action: 'reward-badge', userId, operation, badge, apply });
}

function available(user) {
  return badgeFields(user, [], true).available_badges.map(b => b.id);
}

async function exercise({db, old, young, post, notices, audit}) {
  const handle = handlers(db);
  const oldId = old.id;
  const fresh = () => db.getUserById(oldId, { fresh: true });
  const grant = (badge, apply) => call(handle, oldId, 'grant', badge, apply);
  const revoke = (badge, apply) => call(handle, oldId, 'revoke', badge, apply);

  assert.equal((await grant('role:verified', true)).ok, false);
  assert.equal((await grant('reward:not-a-reward', true)).ok, false);
  assert.equal((await grant(NYAX_USER_BADGE.id, true)).ok, false);
  assert.equal((await call(handle, young.id, 'grant', TENURE_REWARD_ID, true)).ok, false);
  assert.equal((await handle({ action: 'reward-badge', userId: oldId, operation: 'grant', badge: '_Poster_',
    actor: 'override', apply: true })).ok, false);
  assert.equal((await grant('_Poster_')).changed, true);
  assert.deepEqual(await audit(), []);
  assert.ok(!(await fresh()).reward_badges?.includes(POSTER));

  const results = await Promise.all([grant('_Poster_', true), grant(POSTER, true)]);
  assert.equal(results.filter(x => x.ok && x.changed).length, 1);
  assert.equal((await notices()).filter(n => n.name === '_Poster_').length, 1);
  assert.deepEqual((await audit()).map(a => [a.badge_id, a.operation, a.actor]), [[POSTER, 'grant', actor]]);
  assert.equal((await revoke('_Poster_', true)).changed, true);
  assert.equal((await revoke('_Poster_', true)).changed, false);
  await post();
  assert.equal(isRewardRevoked(await fresh(), POSTER), true);
  assert.ok(!available(await fresh()).includes(POSTER));

  assert.ok(available(await fresh()).includes(TENURE_REWARD_ID));
  assert.equal((await revoke(TENURE_REWARD_ID, true)).changed, true);
  await db.recordTenureBadgeNotification(oldId, { id: TENURE_REWARD_ID, name: '1 Month with Nyaitter', months: 1 });
  assert.ok(!available(await fresh()).includes(TENURE_REWARD_ID));
  assert.equal((await notices()).filter(n => n.badge_id === TENURE_REWARD_ID).length, 0);
  assert.equal((await grant(TENURE_REWARD_ID, true)).changed, true);
  assert.ok(available(await fresh()).includes(TENURE_REWARD_ID));

  assert.ok(await db.createExtensionBadge(custom));
  assert.ok(await db.createExtensionBadge({ ...custom, id: 'reward:custom:team:launch' }));
  assert.equal((await grant(custom.name, true)).ok, false, 'ambiguous title');
  assert.equal((await grant(custom.id, true)).changed, true);
  assert.equal((await revoke(custom.id, true)).changed, true);
  assert.equal(await db.grantExtensionBadge({ ...custom, userId: oldId }), false);
  assert.ok(!available(await fresh()).includes(custom.id));

  const originalBadges = config.badges;
  const originalClient = config.client;
  try {
    config.badges = { ...originalBadges, nyaxUserEnabled: true };
    config.client = { ...originalClient, publicUrl: 'https://not-canonical.test' };
    assert.equal((await grant('NyaXUser', true)).ok, false);
    config.client.publicUrl = 'https://nyaitter.jp';
    assert.equal((await grant('NyaXUser', true)).changed, true);
    assert.equal((await grant(NYAX_USER_BADGE.id, true)).changed, false);
    const user = await fresh();
    assert.ok(available(user).includes(NYAX_USER_BADGE.id));
    assert.ok(!badgeFields(user, []).badges.some(b => b.id === NYAX_USER_BADGE.id));
    assert.equal((await notices()).filter(n => n.name === 'NyaXUser').length, 1);
    assert.equal((await revoke('NyaXUser', true)).changed, true);
    assert.ok(!available(await fresh()).includes(NYAX_USER_BADGE.id));
  } finally {
    config.badges = originalBadges;
    config.client = originalClient;
  }
  assert.equal((await audit()).length, 8);
}

test('memory: local operator preview, durable decision semantics, repeat/no-op and suppressed automatic rewards', async () => {
  const db = new InMemoryAdapter();
  const old = await db.createUser({ name: 'Established' });
  old.created_at = new Date('2025-01-01T00:00:00Z');
  const young = await db.createUser({ name: 'New' });
  const post = () => assert.equal(awardPublishedPost(old, {}), undefined);
  const notices = () => [...db.notifications.values()].flat().map(n =>
    ({ name: n.target?.badge?.name, badge_id: n.target?.badge?.id }));
  const audit = () => (db.operatorRewardBadgeActions || []).map(a => ({ ...a, badge_id: a.badgeId }));
  await exercise({ db, old, young, post, notices, audit });
});

test('D1 worker: migrations, immutable audit, author-visible state and transactional badge notifications', async t => {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  sqlite.exec(`
    CREATE TABLE users(id INTEGER PRIMARY KEY, name TEXT, account_operation TEXT, shadow BOOLEAN DEFAULT FALSE,
      freeze TEXT, settings TEXT, created_at TEXT NOT NULL);
    CREATE TABLE posts(user_id INTEGER, scheduled_at TEXT, lock BOOLEAN DEFAULT FALSE,
      group_id TEXT, reply_to INTEGER, repost_to INTEGER);
    CREATE TABLE notifications(user_id INTEGER, type TEXT, message TEXT, target TEXT, created_at TEXT);
    INSERT INTO users(id, name, created_at) VALUES (123, 'Established', '2025-01-01T00:00:00.000Z'),
      (456, 'New', strftime('%Y-%m-%dT%H:%M:%fZ','now'));
  `);
  for (const file of ['0061_account_badges', '0063_extension_permissions', '0065_reward_badge_notifications',
    '0066_badge_details', '0067_nyax_user_badge', '0068_operator_reward_badges']) {
    sqlite.exec(readFileSync(join(__dirname, '../../workers/d1-proxy/migrations', file + '.sql'), 'utf8'));
  }
  const worker = (await import('../../workers/d1-proxy/src/index.js')).default;
  const env = { AUTH_TOKEN: 'fixture', DB: { prepare(sql) {
    const stmt = sqlite.prepare(sql);
    return { bind(...args) {
      return { first: async () => stmt.get(...args) || null,
        run: async () => ({ meta: stmt.run(...args) }), all: async () => ({ results: stmt.all(...args) }) };
    } };
  } } };
  const db = new D1Adapter({
    workerUrl: 'https://d1.test', authToken: env.AUTH_TOKEN,
    fetch: (url, opts) => worker.fetch(new Request(url, opts), env, {}),
  });
  await db.connect();
  t.after(() => db.disconnect());
  const post = () => sqlite.exec('INSERT INTO posts(user_id) VALUES (123)');
  const notices = () => sqlite.prepare("SELECT json_extract(target, '$.badge.name') name, json_extract(target, '$.badge.id') badge_id FROM notifications").all();
  const audit = () => sqlite.prepare('SELECT * FROM operator_reward_badge_actions ORDER BY rowid').all();
  await exercise({ db, old: { id: 123 }, young: { id: 456 }, post, notices, audit });
});

const pgPort = Number(process.env.NYAITTER_TEST_PG_PORT);
test('PostgreSQL: full migrations, concurrent same-badge operations and stored notifications', {skip: !pgPort}, async t => {
  const PostgresAdapter = require('../adapters/database/postgres/PostgresAdapter');
  const db = new PostgresAdapter({ connectionString:
    'postgresql://test@127.0.0.1:' + pgPort + '/postgres?sslmode=disable' });
  await db.connect();
  t.after(() => db.pool.end());
  const old = await db.createUser({ name: 'Established' });
  const young = await db.createUser({ name: 'New' });
  await db.pool.query("UPDATE users SET created_at = '2025-01-01T00:00:00Z' WHERE id = $1", [old.id]);
  const post = () => db.pool.query("INSERT INTO posts(user_id, content) VALUES ($1, 'a synthetic post')", [old.id]);
  const notices = async () => (await db.pool.query(
    "SELECT target#>>'{badge,name}' name, target#>>'{badge,id}' badge_id FROM notifications WHERE user_id=$1", [old.id])).rows;
  const audit = async () => (await db.pool.query(
    'SELECT * FROM operator_reward_badge_actions WHERE user_id=$1 ORDER BY created_at, id', [old.id])).rows;
  await exercise({ db, old, young, post, notices, audit });
});

test('データ移行では取り消しの状態を保持し、操作履歴を再実行しない', async () => {
  const first = new InMemoryAdapter();
  const user = await first.createUser({name: 'Archived'});
  const result = await call(handlers(first), user.id, 'revoke', POSTER, true);
  assert.equal(result.ok, true);
  const snap = await first.exportDataSnapshot();
  assert.ok(!snap.tables_present.includes('operator_reward_badge_actions'));
  const restored = new InMemoryAdapter();
  await restored.importDataSnapshot(snap, {replace: true});
  const migrated = await restored.getUserById(user.id);
  assert.equal(isRewardRevoked(migrated, POSTER), true);
  assert.equal(awardPublishedPost(migrated, {}), undefined);
});
