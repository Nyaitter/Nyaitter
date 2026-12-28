'use strict';

// インポスター判定クエリの等価性・射影・TTL キャッシュと無効化の Postgres(PGlite) テスト。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const PostgresAdapter = require('./postgres/PostgresAdapter');

let PGlite = null;
for (const candidate of ['@electric-sql/pglite', process.env.NYAITTER_TEST_PGLITE_MODULE].filter(Boolean)) {
  try { ({ PGlite } = require(candidate)); break; } catch (_) { /* try next */ }
}

const migration = fs.readFileSync(path.join(__dirname, '../../migrations/126_imposter_lookup_index.sql'), 'utf8');

async function createAdapter() {
  const pg = new PGlite();
  await pg.waitReady;
  await pg.exec(`
    CREATE TABLE users (
      id BIGINT PRIMARY KEY,
      scid TEXT,
      name TEXT,
      handle TEXT,
      handle_id TEXT,
      nyaitter_address TEXT,
      auth_provider TEXT,
      provider_domain TEXT,
      external_id TEXT,
      external_profile JSONB,
      uuid TEXT,
      settings JSONB DEFAULT '{}'::jsonb,
      reward_badges JSONB DEFAULT '[]'::jsonb,
      bio TEXT,
      header_image TEXT,
      icon_data TEXT,
      verify BOOLEAN DEFAULT FALSE,
      admin BOOLEAN DEFAULT FALSE,
      admin_request_excluded BOOLEAN DEFAULT FALSE,
      "freeze" TEXT,
      shadow BOOLEAN DEFAULT FALSE,
      block JSONB DEFAULT '[]'::jsonb,
      account_operation TEXT,
      age_estimate REAL,
      age_source TEXT,
      age_estimated_at TIMESTAMPTZ,
      age_samples INTEGER DEFAULT 0,
      last_active_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE retired_user_ids (id BIGINT PRIMARY KEY);
  `);
  await pg.exec(migration);
  const queries = [];
  const pool = {
    query: (text, params) => {
      queries.push(String(text));
      return pg.query(text, params);
    },
    connect: async () => ({ query: (text, params) => pg.query(text, params), release() {} }),
    end: async () => {},
  };
  const adapter = Object.create(PostgresAdapter.prototype);
  adapter.pool = pool;
  adapter.transactionRetries = 0;
  adapter.retryBaseDelayMs = 1;
  await pg.exec(`
    INSERT INTO users (id, name, auth_provider, settings) VALUES
      (10, 'parent', 'local', '{}'::jsonb),
      (11, 'imp1', 'imposter', '{"imposter":{"parent_id":10,"members":[{"user_id":12,"role":"editor"}]}}'::jsonb),
      (12, 'member', 'local', '{}'::jsonb),
      (13, 'imp2', 'local', '{"imposter":{"parent_id":10}}'::jsonb),
      (14, 'imp3', 'imposter', '{}'::jsonb),
      (15, 'other', 'local', '{"theme":"dark"}'::jsonb);
  `);
  return { pg, adapter, queries };
}

const idsOf = (users) => users.map((user) => Number(user.id));

test('インポスター判定: 親・関連ID・全件が従来と同じ集合を返し、キャッシュが効く', { skip: !PGlite }, async (t) => {
  const { pg, adapter, queries } = await createAdapter();
  t.after(() => pg.close());

  assert.deepEqual(idsOf(await adapter.getImpostersByParentId(10)), [11, 13]);
  assert.deepEqual(idsOf(await adapter.getImpostersByParentId(12)), []);
  assert.deepEqual(idsOf(await adapter.getImpostersRelatedToUserIds([12])), [11]);
  assert.deepEqual(idsOf(await adapter.getImpostersRelatedToUserIds([10])), [11, 13]);
  assert.deepEqual(idsOf(await adapter.getImpostersRelatedToUserIds([14])), [14]);
  assert.deepEqual(idsOf(await adapter.getImpostersRelatedToUserIds([11, 15])), [11]);
  assert.deepEqual(idsOf(await adapter.getImposterUsers()), [11, 13, 14]);

  const imposterQueries = () => queries.filter((sql) => sql.includes('auth_provider') && sql.includes('settings'));
  assert.equal(imposterQueries().length, 1, 'キャッシュ期間中は1回だけ問い合わせる');
  assert.ok(!imposterQueries()[0].includes('SELECT *'), '全列を読まない');
  assert.ok(imposterQueries()[0].includes('WHERE (auth_provider = \'imposter\' OR settings ? \'imposter\')'));
});

test('インポスター判定: 作成・更新・解除・凍結でキャッシュが無効化される', { skip: !PGlite }, async (t) => {
  const { pg, adapter } = await createAdapter();
  t.after(() => pg.close());

  assert.deepEqual(idsOf(await adapter.getImposterUsers()), [11, 13, 14]);

  const created = await adapter.createUser({
    name: 'created imposter',
    auth_provider: 'imposter',
    settings: { imposter: { parent_id: 10 } },
  });
  assert.ok(idsOf(await adapter.getImpostersByParentId(10)).includes(Number(created.id)));

  await adapter.updateUserProfile(11, {
    settings: { imposter: { parent_id: 20, members: [{ user_id: 12, role: 'editor' }] } },
  });
  assert.deepEqual(idsOf(await adapter.getImpostersByParentId(10)), [13, Number(created.id)]);
  assert.deepEqual(idsOf(await adapter.getImpostersByParentId(20)), [11]);

  await adapter.updateUserProfile(11, { freeze: 'frozen for test' });
  assert.equal((await adapter.getImpostersByParentId(20))[0].freeze, 'frozen for test');

  await adapter.updateUserProfile(13, { settings: {} });
  assert.ok(!idsOf(await adapter.getImposterUsers()).includes(13));

  await adapter.updateUserProfile(11, { settings: {} });
  assert.deepEqual(idsOf(await adapter.getImpostersRelatedToUserIds([12])), []);
  assert.deepEqual(idsOf(await adapter.getImposterUsers()), [11, 14, Number(created.id)]);
});

test('インポスター判定: 部分 GIN 索引が使える', { skip: !PGlite }, async (t) => {
  const { pg, adapter } = await createAdapter();
  t.after(() => pg.close());
  await pg.exec('SET enable_seqscan = off');
  const { rows } = await pg.query(`EXPLAIN SELECT id FROM users WHERE (auth_provider = 'imposter' OR settings ? 'imposter')`);
  assert.ok(rows.some((row) => String(row['QUERY PLAN']).includes('users_imposter_lookup_idx')));
  assert.deepEqual(idsOf(await adapter.getImposterUsers()), [11, 13, 14]);
});
