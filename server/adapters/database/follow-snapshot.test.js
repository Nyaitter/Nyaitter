'use strict';

// getFollowRelationshipSnapshot が候補を500件で切り捨てないことの回帰テスト。
// 切り捨てがあると、接続中のフォロワーが500人を超えた著者の投稿が
// Realtime で残りのフォロワーへ届かなくなる。1クエリの対象は500件までに
// 区切る有界性は維持する。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const PostgresAdapter = require('./postgres/PostgresAdapter');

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
