'use strict';

// 拡張フォローの判定が候補の著者に限られることの回帰テスト。
// 全二段先の列挙はフォロー先の数に比例し、上限で切り捨てると
// 候補の著者が偶然外れる。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const PostgresAdapter = require('./postgres/PostgresAdapter');
const InMemoryAdapter = require('./InMemoryAdapter');

function pgAdapter(captured) {
  const adapter = new PostgresAdapter({});
  adapter.pool = {
    async query(sql, params) {
      const text = String(sql);
      captured.push({ text, params });
      if (text.includes('unnest')) return { rows: [{ user_id: 3 }] };
      if (text.includes('FROM follows') && text.includes('LIMIT')) {
        return { rows: [{ following_id: 2 }] };
      }
      if (text.includes('FROM users')) return { rows: [{ id: 1, block: [] }] };
      return { rows: [] };
    },
  };
  return adapter;
}

test('候補が渡された場合は候補についてだけ拡張フォローを判定する', async () => {
  const captured = [];
  const profile = await pgAdapter(captured)
    .getUserRecommendationProfile(1, { extendedCandidateIds: [3, 4, 3, 1] });
  assert.deepEqual(profile.extendedFollows, [3]);
  const scoped = captured.find((entry) => entry.text.includes('unnest'));
  assert.ok(scoped, '候補単位の判定クエリが無い');
  assert.deepEqual(scoped.params, [[2], [3, 4]]);
  assert.ok(!captured.some((entry) => entry.text.includes('LIMIT 1000')));
});

test('候補が空の場合は拡張フォローの判定を行わない', async () => {
  const captured = [];
  const profile = await pgAdapter(captured)
    .getUserRecommendationProfile(1, { extendedCandidateIds: [] });
  assert.deepEqual(profile.extendedFollows, []);
  assert.ok(!captured.some((entry) => entry.text.includes('f2.following_id')));
});

test('インメモリでも候補に限って拡張フォローを返す', async () => {
  const db = new InMemoryAdapter();
  const viewer = await db.createUser({ name: 'viewer' });
  const middle = await db.createUser({ name: 'middle' });
  const targetA = await db.createUser({ name: 'target-a' });
  const targetB = await db.createUser({ name: 'target-b' });
  await db.toggleFollow(viewer.id, middle.id);
  await db.toggleFollow(middle.id, targetA.id);
  await db.toggleFollow(middle.id, targetB.id);

  const scoped = await db.getUserRecommendationProfile(viewer.id, {
    extendedCandidateIds: [targetA.id],
  });
  assert.deepEqual(scoped.extendedFollows, [targetA.id]);

  const none = await db.getUserRecommendationProfile(viewer.id, {
    extendedCandidateIds: [],
  });
  assert.deepEqual(none.extendedFollows, []);

  const all = await db.getUserRecommendationProfile(viewer.id);
  assert.deepEqual(
    [...all.extendedFollows].sort((a, b) => a - b),
    [targetA.id, targetB.id].sort((a, b) => a - b),
  );
});
