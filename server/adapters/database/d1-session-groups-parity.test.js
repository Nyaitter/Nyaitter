'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');
const D1Adapter = require('./d1/D1Adapter');

// セッション一括取得でセッション側の作成日時がユーザー側の作成日時に
// 上書きされないことと、グループ一括取得が単体取得と同じ形を返すことを、
// 実物の Worker を SQLite スタブで実行して固定する。
function d1Binding(sqlite) {
  return {
    prepare(sql) {
      let args = [];
      return {
        bind(...values) { args = values; return this; },
        async run() {
          const info = sqlite.prepare(sql).run(...args);
          return { meta: { changes: info.changes, last_row_id: Number(info.lastInsertRowid) } };
        },
        async all() { return { results: sqlite.prepare(sql).all(...args) }; },
        async first() { return sqlite.prepare(sql).get(...args) || null; },
      };
    },
    async batch(statements) {
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      return results;
    },
  };
}

async function setup() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY, scid TEXT, name TEXT, handle TEXT, handle_id TEXT, nyaitter_address TEXT,
      auth_provider TEXT DEFAULT 'local', provider_domain TEXT, external_id TEXT, external_profile TEXT,
      uuid TEXT, settings TEXT DEFAULT '{}', bio TEXT DEFAULT '', header_image TEXT, icon_data TEXT,
      verify INTEGER DEFAULT 0, admin INTEGER DEFAULT 0, admin_request_excluded INTEGER DEFAULT 0,
      freeze TEXT, shadow INTEGER DEFAULT 0, block TEXT DEFAULT '[]', account_operation TEXT,
      age_estimate INTEGER, age_source TEXT, age_estimated_at TEXT, age_samples INTEGER DEFAULT 0,
      created_at TEXT
    );
    CREATE TABLE sessions (
      session_id TEXT PRIMARY KEY, token TEXT UNIQUE NOT NULL, user_id INTEGER NOT NULL,
      ip_hash TEXT, ip_masked TEXT, user_agent TEXT, expires_at TEXT NOT NULL, created_at TEXT
    );
    CREATE TABLE groups (
      id TEXT PRIMARY KEY, owner_id INTEGER NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
      icon_data TEXT, header_image TEXT, visibility TEXT NOT NULL DEFAULT 'open', deleted_at TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE group_memberships (
      group_id TEXT, user_id INTEGER, status TEXT, joined_at TEXT
    );
    CREATE TABLE group_roles (
      id TEXT PRIMARY KEY, group_id TEXT NOT NULL, name TEXT NOT NULL, permissions TEXT NOT NULL DEFAULT '[]',
      is_system INTEGER NOT NULL DEFAULT 0, sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
  `);
  const insertRole = sqlite.prepare('INSERT INTO group_roles (id, group_id, name, permissions, is_system, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  insertRole.run('role-a', 'g1', '管理者', '["admin"]', 1, 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
  insertRole.run('role-b', 'g1', '一般', '[]', 0, 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
  insertRole.run('role-c', 'g2', '他所', '[]', 0, 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
  sqlite.prepare('INSERT INTO users (id, name, created_at) VALUES (?, ?, ?)')
    .run(7, '七', '2020-01-01T00:00:00.000Z');
  sqlite.prepare('INSERT INTO sessions (session_id, token, user_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('sess-1', 'token-1', 7, '2999-01-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z');
  const insertGroup = sqlite.prepare('INSERT INTO groups (id, owner_id, name, visibility, deleted_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
  insertGroup.run('g1', 7, '公開', 'open', null, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
  insertGroup.run('g2', 7, '非公開', 'private', null, '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z');
  insertGroup.run('g3', 7, '削除済み', 'open', '2026-02-01T00:00:00.000Z', '2026-01-03T00:00:00.000Z', '2026-01-03T00:00:00.000Z');
  const insertMembership = sqlite.prepare('INSERT INTO group_memberships (group_id, user_id, status, joined_at) VALUES (?, ?, ?, ?)');
  insertMembership.run('g1', 7, 'active', '2026-03-01T00:00:00.000Z');
  insertMembership.run('g1', 8, 'active', '2026-03-02T00:00:00.000Z');
  insertMembership.run('g1', 9, 'pending', '2026-03-03T00:00:00.000Z');
  insertMembership.run('g2', 7, 'active', '2026-03-04T00:00:00.000Z');

  const workerUrl = pathToFileURL(path.join(__dirname, '../../../workers/d1-proxy/src/index.js')).href;
  const worker = (await import(workerUrl)).default;
  const env = { DB: d1Binding(sqlite), AUTH_TOKEN: 'test-token' };
  async function call(method, requestPath, body) {
    const response = await worker.fetch(new Request(`https://d1-proxy.test${requestPath}`, {
      method,
      headers: { Authorization: ['Bearer', 'test-token'].join(' '), 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    }), env, {});
    return { status: response.status, body: await response.json() };
  }
  return { call, sqlite };
}

test('D1 は対象会話の未読著者だけを返し、メンバーでない会話を返さない', async (t) => {
  const { call, sqlite } = await setup();
  t.after(() => sqlite.close());
  sqlite.exec('CREATE TABLE group_dms (id TEXT PRIMARY KEY, host_id INTEGER, member TEXT, unread TEXT, post TEXT)');
  const insert = sqlite.prepare('INSERT INTO group_dms VALUES (?, ?, ?, ?, ?)');
  for (let i = 1; i <= 50; i++) {
    insert.run(`visible-${i}`, 8, '[7,8]', '{"7":1}', '[{"userid":8},{"userid":9}]');
  }
  insert.run('private', 8, '[8,9]', '{"7":1}', '[{"userid":8}]');
  insert.run('read', 8, '[7,8]', '{"7":0}', '[{"userid":8}]');
  const adapter = new D1Adapter({ baseUrl: 'https://d1-proxy.test' });
  adapter._read = async (pathname) => {
    const response = await call('GET', pathname);
    assert.equal(response.status, 200);
    return response.body;
  };
  assert.equal((await adapter.getGroupDmVisibilityDataForUser(7)).length, 50);
  const restricted = await adapter.getGroupDmVisibilityDataForUser(7, ['visible-2', 'private', 'read', 'visible-2']);
  assert.deepEqual(restricted.map((row) => [row.id, row.unread_author_ids]), [['visible-2', [9]]]);
  assert.deepEqual(await adapter.getGroupDmVisibilityDataForUser(7, []), []);
});

test('セッション一括取得はセッションとユーザーの作成日時を取り違えない', async () => {
  const { call } = await setup();
  const bulk = await call('POST', '/sessions/users-by-tokens', { tokens: ['token-1'] });
  assert.equal(bulk.status, 200);
  assert.equal(bulk.body.length, 1);
  assert.equal(bulk.body[0].session.createdAt, '2026-06-01T00:00:00.000Z');
  assert.equal(bulk.body[0].user.created_at, '2020-01-01T00:00:00.000Z');

  const single = await call('GET', '/sessions/token-user/token-1');
  assert.equal(single.status, 200);
  assert.equal(single.body.session.created_at, '2026-06-01T00:00:00.000Z');
  assert.equal(single.body.user.created_at, '2020-01-01T00:00:00.000Z');
});

test('グループ一括取得は削除済みを除きメンバー数付きで返す', async () => {
  const { call } = await setup();
  const batch = await call('POST', '/groups/batch', { ids: ['g1', 'g2', 'g3', 'missing'] });
  assert.equal(batch.status, 200);
  const byId = new Map(batch.body.map((group) => [group.id, group]));
  assert.deepEqual([...byId.keys()].sort(), ['g1', 'g2']);
  assert.equal(byId.get('g1').memberCount, 2);
  assert.equal(byId.get('g2').memberCount, 1);

  const single = await call('GET', '/groups/g1');
  assert.equal(single.status, 200);
  assert.deepEqual(byId.get('g1'), single.body);

  const empty = await call('POST', '/groups/batch', { ids: [] });
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.body, []);
});

test('ロール単体取得は一覧からの検索と一致する', async () => {
  const { call } = await setup();
  const list = await call('GET', '/groups/g1/roles');
  assert.equal(list.status, 200);
  const fromList = list.body.find((role) => String(role.id) === 'role-b') || null;
  const single = await call('GET', '/groups/g1/roles/role-b');
  assert.equal(single.status, 200);
  assert.deepEqual(single.body, fromList);
  const missing = await call('GET', '/groups/g1/roles/role-c');
  assert.equal(missing.status, 404);
});
