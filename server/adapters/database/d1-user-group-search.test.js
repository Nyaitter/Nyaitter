'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');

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
      created_at TEXT, last_active_at TEXT, reward_badges TEXT DEFAULT '[]'
    );
    CREATE TABLE groups (
      id TEXT PRIMARY KEY, owner_id INTEGER NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
      icon_data TEXT, header_image TEXT, visibility TEXT NOT NULL DEFAULT 'open',
      deleted_at TEXT, created_at TEXT, updated_at TEXT
    );
    CREATE TABLE group_memberships (
      group_id TEXT NOT NULL, user_id INTEGER NOT NULL, role_id TEXT,
      status TEXT NOT NULL DEFAULT 'active', joined_at TEXT, updated_at TEXT,
      PRIMARY KEY (group_id, user_id)
    );
  `);
  const workerUrl = pathToFileURL(path.join(__dirname, '../../../workers/d1-proxy/src/index.js')).href;
  const worker = (await import(workerUrl)).default;
  const env = { DB: d1Binding(sqlite), AUTH_TOKEN: 'test-token' };
  async function call(method, requestPath, body) {
    const response = await worker.fetch(new Request(`https://d1-proxy.test${requestPath}`, {
      method,
      headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    }), env, {});
    return { status: response.status, body: await response.json() };
  }
  sqlite.exec(`
    INSERT INTO users (id, name, handle, handle_id, bio, icon_data, header_image, verify, admin, settings, shadow, freeze, created_at) VALUES
      (1, 'Alice', '#0001', 'alice', '猫と写真が好き', 'icon.png', NULL, 1, 0, '{"lock":true}', 0, NULL, '2026-01-01T00:00:00.000Z'),
      (2, 'Bob', '#0002', 'bob', '犬とゲーム', '', 'header.png', 0, 1, '{"imposter":{"parent_id":1}}', 0, NULL, '2026-02-01T00:00:00.000Z'),
      (3, 'Carol', '#0003', 'carol', '100% cat', NULL, NULL, 0, 0, '{}', 0, NULL, '2026-03-01T00:00:00.000Z'),
      (4, 'Shadow 猫', '#0004', 'shadow', '猫', 'i.png', NULL, 1, 0, '{}', 1, NULL, '2026-02-15T00:00:00.000Z'),
      (5, 'Frozen 猫', '#0005', 'frozen', '猫', NULL, NULL, 1, 0, '{}', 0, '2030-01-01', '2026-02-20T00:00:00.000Z');
    INSERT INTO groups (id, owner_id, name, description, icon_data, visibility, created_at) VALUES
      ('123e4567-e89b-42d3-a456-426614174000', 1, '猫グループ', '猫のための場所', 'icon.png', 'open', '2026-01-01T00:00:00.000Z'),
      ('123e4567-e89b-42d3-a456-426614174001', 2, '犬グループ', '', NULL, 'open_invite', '2026-02-01T00:00:00.000Z'),
      ('123e4567-e89b-42d3-a456-426614174002', 1, '猫秘密', '猫', 'secret.png', 'private', '2026-03-01T00:00:00.000Z');
    INSERT INTO group_memberships (group_id, user_id, status) VALUES
      ('123e4567-e89b-42d3-a456-426614174000', 1, 'active'),
      ('123e4567-e89b-42d3-a456-426614174000', 2, 'active'),
      ('123e4567-e89b-42d3-a456-426614174001', 2, 'active');
  `);
  return { sqlite, call };
}

test('D1 のユーザー検索でテキスト演算子と属性フィルターが動く', async () => {
  const { call } = await setup();
  const search = async (q, options = {}) => {
    const params = new URLSearchParams({ q, excludeSearchExcluded: 'true', ...options });
    const res = await call('GET', `/users/search?${params}`);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return Array.isArray(res.body) ? res.body : res.body.users;
  };
  const sortedIds = (users) => users.map((user) => user.id).sort((a, b) => a - b);

  assert.deepEqual((await search('猫 写真')).map((user) => user.id), [1]);
  assert.deepEqual(sortedIds(await search('Alice OR Carol')), [1, 3]);
  assert.deepEqual((await search('"猫と"')).map((user) => user.id), [1]);
  assert.deepEqual((await search('-犬')).map((user) => user.id), [1, 3]);
  assert.deepEqual((await search('is:verified')).map((user) => user.id), [1]);
  assert.deepEqual((await search('is:locked')).map((user) => user.id), [1]);
  assert.deepEqual((await search('is:admin')).map((user) => user.id), [2]);
  assert.deepEqual((await search('is:imposter')).map((user) => user.id), [2]);
  assert.deepEqual(sortedIds(await search('has:bio')), [1, 2, 3]);
  assert.deepEqual((await search('has:icon')).map((user) => user.id), [1]);
  assert.deepEqual((await search('has:header')).map((user) => user.id), [2]);
  assert.deepEqual((await search('id:#0002')).map((user) => user.id), [2]);
  assert.deepEqual((await search('handle:@alice')).map((user) => user.id), [1]);
  assert.deepEqual((await search('name:carol')).map((user) => user.id), [3]);
  assert.deepEqual((await search('bio:100%')).map((user) => user.id), [3]);
  assert.deepEqual((await search('since:2026-02-01 until:2026-03-01')).map((user) => user.id), [2]);
  assert.deepEqual((await search('at:2026-01-01')).map((user) => user.id), [1]);

  // 演算子なしの通常検索は従来どおり動く。
  assert.deepEqual((await search('Alice')).map((user) => user.id), [1]);

  // 検索除外ユーザーは通常の検索から外れる。除外指定なしなら含まれる。
  assert.deepEqual(sortedIds(await search('is:verified 猫')), [1]);
  assert.deepEqual(sortedIds(await search('is:verified 猫', { excludeSearchExcluded: 'false' })), [1, 4, 5]);

  const invalid = await call('GET', `/users/search?q=${encodeURIComponent('is:bot')}`);
  assert.equal(invalid.status, 400);
  assert.match(invalid.body.error, /is:/);
});

test('D1 のユーザー検索は sort:newest のカーソルページングが動く', async () => {
  const { call } = await setup();
  const first = await call('GET', `/users/search?q=${encodeURIComponent('sort:newest')}&limit=2&withNextCursor=true&excludeSearchExcluded=true`);
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.users.map((user) => user.id), [3, 2]);
  assert.equal(first.body.has_more, true);
  assert.ok(first.body.next_cursor);
  const second = await call('GET', `/users/search?q=${encodeURIComponent('sort:newest')}&limit=2&withNextCursor=true&excludeSearchExcluded=true&cursor=${encodeURIComponent(first.body.next_cursor)}`);
  assert.equal(second.status, 200);
  assert.deepEqual(second.body.users.map((user) => user.id), [1]);
  assert.equal(second.body.has_more, false);
});

test('D1 のグループ検索でテキスト演算子と属性フィルターが動く', async () => {
  const { call } = await setup();
  const search = async (query) => {
    const params = new URLSearchParams({ query, visibility: 'open,open_invite' });
    const res = await call('GET', `/groups?${params}`);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body.map((group) => group.name);
  };

  assert.deepEqual(await search('猫'), ['猫グループ']);
  assert.deepEqual(await search('猫 場所'), ['猫グループ']);
  assert.deepEqual(await search('"猫の"'), ['猫グループ']);
  assert.deepEqual(await search('猫 OR 犬'), ['犬グループ', '猫グループ']);
  assert.deepEqual(await search('-猫'), ['犬グループ']);
  assert.deepEqual(await search('name:犬'), ['犬グループ']);
  assert.deepEqual(await search('description:場所'), ['猫グループ']);
  assert.deepEqual(await search('has:description'), ['猫グループ']);
  assert.deepEqual(await search('has:icon'), ['猫グループ']);
  assert.deepEqual(await search('is:open'), ['猫グループ']);
  assert.deepEqual(await search('is:open_invite'), ['犬グループ']);
  assert.deepEqual(await search('is:public'), ['犬グループ', '猫グループ']);
  assert.deepEqual(await search('is:private'), []);
  assert.deepEqual(await search('min_members:2'), ['猫グループ']);
  assert.deepEqual(await search('-min_members:2'), ['犬グループ']);
  assert.deepEqual(await search('id:123e4567-e89b-42d3-a456-426614174001'), ['犬グループ']);
  assert.deepEqual(await search('owner:@alice'), ['猫グループ']);
  assert.deepEqual(await search('owner:2'), ['犬グループ']);
  assert.deepEqual(await search('owner:#0001'), ['猫グループ']);
  assert.deepEqual(await search('since:2026-02-01'), ['犬グループ']);
  assert.deepEqual(await search('until:2026-02-15'), ['犬グループ', '猫グループ']);
  assert.deepEqual(await search('sort:name'), ['犬グループ', '猫グループ']);
  assert.deepEqual(await search('sort:members'), ['猫グループ', '犬グループ']);
  assert.deepEqual(await search('sort:oldest'), ['猫グループ', '犬グループ']);
  assert.deepEqual(await search('秘密'), []);

  const invalid = await call('GET', `/groups?query=${encodeURIComponent('min_members:abc')}`);
  assert.equal(invalid.status, 400);
  assert.match(invalid.body.error, /min_members:/);
});

test('D1 profile group filter counts authored top-level posts and respects mutual membership', async (t) => {
  const { sqlite, call } = await setup();
  t.after(() => sqlite.close());
  const shared = '123e4567-e89b-42d3-a456-426614174000';
  const replyOnly = '123e4567-e89b-42d3-a456-426614174001';
  const ownOnly = '123e4567-e89b-42d3-a456-426614174002';
  sqlite.exec(`
    CREATE TABLE posts (group_id TEXT, user_id INTEGER, reply_to INTEGER);
    INSERT INTO group_memberships(group_id,user_id,status) VALUES ('${ownOnly}',1,'active'), ('${ownOnly}',2,'pending'), ('${replyOnly}',1,'active');
    INSERT INTO posts(group_id,user_id,reply_to) VALUES ('${shared}',1,NULL), ('${ownOnly}',1,NULL), ('${replyOnly}',2,NULL), ('${replyOnly}',1,1);
  `);
  const get = async (params) => {
    const result = await call('GET', '/users/1/profile-groups?' + new URLSearchParams(params));
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return result.body;
  };
  assert.deepEqual((await get({viewer:1, has_posts:1})).groups.map(g=>g.id), [ownOnly, shared]);
  const mutual = await get({viewer:2, has_posts:1});
  assert.equal(mutual.total, 1);
  assert.deepEqual(mutual.groups.map(g=>[g.id,g.member_count,g.has_posts]), [[shared,2,true]]);
  assert.deepEqual(await get({viewer:2,has_posts:1,offset:1}), {total:1,groups:[]});
  assert.deepEqual(await get({viewer:2,group_id:ownOnly}), {total:0,groups:[]});
  assert.deepEqual(await get({viewer:3,group_id:shared}), {total:0,groups:[]});
  assert.equal((await get({viewer:2,group_id:replyOnly})).groups[0].has_posts,false);
  assert.deepEqual(await get({viewer:2,group_id:replyOnly,has_posts:1}), {total:0,groups:[]});
  sqlite.prepare('UPDATE groups SET deleted_at = ? WHERE id = ?').run('2026-12-30', shared);
  assert.deepEqual(await get({viewer:2,group_id:shared}), {total:0,groups:[]});
});
