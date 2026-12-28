'use strict';

// getUserBySessionToken が users のワイド行を毎回結合せず、軽いセッション行と
// ユーザーキャッシュで認証することの回帰テスト。凍結・アカウント操作・削除で
// キャッシュが更新/破棄され、古い行が認証に使われないことも確かめる。
const assert = require('node:assert/strict');
const { test } = require('node:test');
const PostgresAdapter = require('./postgres/PostgresAdapter');

let PGlite = null;
for (const candidate of ['@electric-sql/pglite', process.env.NYAITTER_TEST_PGLITE_MODULE].filter(Boolean)) {
  try {
    ({ PGlite } = require(candidate));
    break;
  } catch (_) { /* try next */ }
}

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
    CREATE TABLE sessions (
      session_id TEXT PRIMARY KEY,
      token TEXT UNIQUE NOT NULL,
      user_id BIGINT NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      ip_hash TEXT,
      ip_masked TEXT,
      user_agent TEXT
    );
  `);
  const queries = [];
  const pool = {
    query: (text, params) => {
      queries.push({ sql: String(text), params });
      return pg.query(text, params);
    },
    connect: async () => ({
      query: (text, params) => {
        queries.push({ sql: String(text), params });
        return pg.query(text, params);
      },
      release() {},
    }),
    end: async () => {},
  };
  const adapter = Object.create(PostgresAdapter.prototype);
  adapter.pool = pool;
  adapter.transactionRetries = 0;
  adapter.retryBaseDelayMs = 1;
  await pg.exec(`
    INSERT INTO users (id, name, auth_provider, settings) VALUES
      (10, 'alice', 'local', '{"theme":"dark"}'::jsonb),
      (11, 'bob', 'nyaitter', '{}'::jsonb);
    INSERT INTO sessions (session_id, token, user_id, expires_at) VALUES
      ('sid-1', 'tok-1', 10, NOW() + INTERVAL '1 day'),
      ('sid-2', 'tok-expired', 10, NOW() - INTERVAL '1 hour');
  `);
  return { pg, adapter, queries };
}

const isUserRowQuery = (entry) => /\bFROM users\b/i.test(entry.sql) && !/FROM sessions/i.test(entry.sql);

test('getUserBySessionToken はセッション行だけを引き、ユーザーはキャッシュから返す', { skip: !PGlite }, async (t) => {
  const { pg, adapter, queries } = await createAdapter();
  t.after(() => pg.close());

  const first = await adapter.getUserBySessionToken('tok-1');
  assert.equal(Number(first.id), 10);
  assert.equal(first.name, 'alice');
  assert.equal(first.settings.theme, 'dark');
  // セッション検索は users と結合せず、ワイド行 SELECT u.* を持たない。
  const sessionQuery = queries.find((entry) => /FROM sessions/i.test(entry.sql));
  assert.ok(sessionQuery);
  assert.ok(!/JOIN\s+users/i.test(sessionQuery.sql), 'sessions と users を結合しない');
  assert.ok(!/u\.\*/.test(sessionQuery.sql), 'SELECT u.* を取得しない');
  assert.match(sessionQuery.sql, /token, expires_at, session_id, user_id/i);
  assert.equal(queries.filter(isUserRowQuery).length, 1);

  // 2回目はユーザーキャッシュが効き、発行されるのはセッション検索だけ。
  const beforeSecond = queries.length;
  const second = await adapter.getUserBySessionToken('tok-1');
  assert.equal(Number(second.id), 10);
  assert.equal(queries.length, beforeSecond + 1);
  assert.match(queries[queries.length - 1].sql, /FROM sessions/i);
  assert.equal(queries.filter(isUserRowQuery).length, 1);

  // 期限切れ・存在しないトークンは null。
  assert.equal(await adapter.getUserBySessionToken('tok-expired'), null);
  assert.equal(await adapter.getUserBySessionToken('missing'), null);
  assert.equal(await adapter.getUserBySessionToken(''), null);

  // 凍結は updateUserProfile がキャッシュを更新するので即座に認証へ反映される。
  await adapter.updateUserProfile(10, { freeze: 'spam' });
  assert.equal((await adapter.getUserBySessionToken('tok-1')).freeze, 'spam');
  assert.equal(queries.filter(isUserRowQuery).length, 1, 'キャッシュ更新のみで再取得しない');
  await adapter.updateUserProfile(10, { freeze: null });
  assert.equal((await adapter.getUserBySessionToken('tok-1')).freeze, null);

  // アカウント操作中（削除処理中など）も即座に反映される。
  await adapter.beginAccountOperation(10, 'deleting');
  assert.equal((await adapter.getUserBySessionToken('tok-1')).account_operation, 'deleting');
  await adapter.finishAccountOperation(10, 'deleting');
  assert.equal((await adapter.getUserBySessionToken('tok-1')).account_operation, null);
  assert.equal(queries.filter(isUserRowQuery).length, 1);

  // 削除時などに使う _invalidateUserCache 後は DB から取り直す。
  adapter._invalidateUserCache(10);
  const refreshed = await adapter.getUserBySessionToken('tok-1');
  assert.equal(Number(refreshed.id), 10);
  assert.equal(queries.filter(isUserRowQuery).length, 2);
});

test('getUserBySessionToken は削除されたユーザーのセッションを返さない', { skip: !PGlite }, async (t) => {
  const { pg, adapter } = await createAdapter();
  t.after(() => pg.close());
  // キャッシュにユーザーを載せてから、セッションとユーザーを削除する。
  assert.equal(Number((await adapter.getUserBySessionToken('tok-1')).id), 10);
  await pg.exec("DELETE FROM sessions WHERE token = 'tok-1'; DELETE FROM users WHERE id = 10;");
  adapter._invalidateUserCache(10);
  assert.equal(await adapter.getUserBySessionToken('tok-1'), null);
  // セッションだけ残ってユーザーが消えた場合も null（INNER JOIN と等価）。
  await pg.exec("INSERT INTO sessions (session_id, token, user_id, expires_at) VALUES ('sid-3', 'tok-orphan', 999, NOW() + INTERVAL '1 day');");
  assert.equal(await adapter.getUserBySessionToken('tok-orphan'), null);
});
