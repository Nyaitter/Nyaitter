'use strict';

// getFollowRelationshipSnapshot が候補を500件で切り捨てないことの回帰テスト。
// 切り捨てがあると、接続中のフォロワーが500人を超えた著者の投稿が
// Realtime で残りのフォロワーへ届かなくなる。1クエリの対象は500件までに
// 区切る有界性は維持する。

const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');
const DatabaseAdapter = require('./DatabaseAdapter');
const D1Adapter = require('./d1/D1Adapter');
const InMemoryAdapter = require('./InMemoryAdapter');
const PostgresAdapter = require('./postgres/PostgresAdapter');
const { decodePostCursor } = require('../../utils/postCursor');

function adapterWithFollows(followPairs) {
  const adapter = new PostgresAdapter({});
  const follows = new Set(followPairs.map(([a, b]) => `${a}:${b}`));
  const querySizes = [];
  adapter.pool = {
    async query(_sql, [userId, ids]) {
      querySizes.push(ids.length);
      const rows = [];
      for (const id of ids) {
        if (follows.has(`${userId}:${id}`)) rows.push({ user_id: id, direction: 'following' });
        if (follows.has(`${id}:${userId}`)) rows.push({ user_id: id, direction: 'follower' });
      }
      return { rows };
    },
  };
  return { adapter, querySizes };
}

test('候補が500件を超えても全件が関係判定される', async () => {
  const authorId = 1;
  const candidates = Array.from({ length: 1200 }, (_, i) => i + 2);
  const pairs = candidates.map((id) => [id, authorId]); // 全員が著者をフォロー
  const { adapter, querySizes } = adapterWithFollows(pairs);

  const snapshot = await adapter.getFollowRelationshipSnapshot(authorId, candidates);

  assert.equal(snapshot.followerIds.length, 1200);
  assert.deepEqual([...snapshot.followerIds].sort((a, b) => a - b), candidates);
  assert.equal(snapshot.followingIds.length, 0);
  assert.ok(querySizes.length >= 2, '複数クエリに分割される');
  assert.ok(querySizes.every((size) => size <= 500), '1クエリは500件まで');
});

test('候補が少ない場合は従来どおり双方向を返す', async () => {
  const { adapter, querySizes } = adapterWithFollows([[1, 2], [3, 1], [4, 5]]);

  const snapshot = await adapter.getFollowRelationshipSnapshot(1, [2, 3, 4, 1, 2]);

  assert.deepEqual(snapshot.followingIds, [2]);
  assert.deepEqual(snapshot.followerIds, [3]);
  assert.deepEqual(querySizes, [3]);
});

test('候補が空ならクエリを発行しない', async () => {
  const { adapter, querySizes } = adapterWithFollows([]);
  const snapshot = await adapter.getFollowRelationshipSnapshot(1, []);
  assert.deepEqual(snapshot, { followingIds: [], followerIds: [] });
  assert.deepEqual(querySizes, []);
});

test('フォロー一覧の順序とカーソルはメモリと PostgreSQL 用クエリで一致する', async (t) => {
  const memory = new InMemoryAdapter();
  const pg = new PostgresAdapter({});
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  sql.function('GREATEST', (a, b) => a > b ? a : b);
  sql.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, created_at TEXT);
    CREATE TABLE follows (follower_id INTEGER, following_id INTEGER, created_at TEXT);
  `);
  pg.pool = {
    async query(query, params) {
      const bindings = Object.fromEntries(params.map((value, i) => [`$${i + 1}`, value]));
      return { rows: sql.prepare(query).all(bindings) };
    },
  };

  for (let id = 1; id <= 6; id++) {
    memory.users.set(id, { id });
    sql.prepare('INSERT INTO users VALUES (?, ?)').run(id, '2025-01-01T00:00:00.000Z');
  }
  const date = (day) => `2026-01-0${day}T00:00:00.000Z`;
  for (const [from, to, day] of [
    [1, 2, 1], [2, 1, 3], [1, 3, 3], [3, 1, 1],
    [1, 4, 2], [4, 1, 2], [1, 5, 3], [6, 1, 3],
  ]) {
    await memory.toggleFollow(from, to);
    memory.follows.set(`${from}:${to}`, date(day));
    sql.prepare('INSERT INTO follows VALUES (?, ?, ?)').run(from, to, date(day));
  }

  for (const db of [memory, pg]) {
    for (const [method, expected] of [
      ['getFollowing', [5, 3, 4, 2]],
      ['getFollowers', [6, 2, 4, 3]],
      ['getFriends', [3, 2, 4]],
    ]) {
      const first = await db[method](1, 1, 0, { withNextCursor: true });
      assert.deepEqual(first.users.map((u) => u.id), expected.slice(0, 1));
      assert.equal(first.has_more, true);
      assert.deepEqual(decodePostCursor(first.next_cursor), { id: expected[0], createdAt: date(3) });

      // 同時刻の次の ID から再開し、カーソル指定時は offset を使わない。
      const rest = await db[method](1, 3, 10, { cursor: first.next_cursor, withNextCursor: true });
      assert.deepEqual(rest.users.map((u) => u.id), expected.slice(1));
      assert.equal(rest.has_more, false);
      assert.equal(rest.next_cursor, null);
      const offset = await db[method](1, 2, 1, { cursor: 'invalid' });
      assert.deepEqual(offset.map((u) => u.id), expected.slice(1, 3));
      assert.deepEqual(await db[method](10), []);
    }
  }
});

test('D1 の各フォロー一覧は取得先とカーソル指定を維持する', async () => {
  const db = new D1Adapter();
  for (const [method, path] of [
    ['getFollowing', 'following'], ['getFollowers', 'followers'], ['getFriends', 'friends'],
  ]) {
    const users = [{ id: 2 }];
    db._read = async (url, options) => {
      assert.equal(url, `/users/1/${path}?limit=500&offset=4&cursor=abc&withNextCursor=true`);
      assert.deepEqual(options, { cacheSeconds: 0 });
      return { users, has_more: 1, next_cursor: 'def' };
    };
    assert.deepEqual(await db[method](1, 600, 4, { cursor: 'abc', withNextCursor: true }),
      { users, has_more: true, next_cursor: 'def' });
    db._read = async (url) => {
      assert.equal(url, `/users/1/${path}?limit=100&offset=0`);
      return users;
    };
    assert.deepEqual(await db[method](1), users);
  }
});

test('フォロー一覧に未対応のアダプタはメソッドごとのエラーを返す', async () => {
  const db = new DatabaseAdapter();
  for (const method of ['getFollowing', 'getFollowers', 'getFriends']) {
    await assert.rejects(db[method](1), { message: `${method}() must be implemented` });
  }
});
