'use strict';

// ゲスト向けおすすめユーザーが、新しい shadow／imposter ユーザーに
// 取得窓を占有されても空にならないことの回帰テスト。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const { buildMemberRanker, getRecommendedUsers } = require('./UserRecommendationService');

const BASE_TIME = Date.UTC(2026, 0, 1, 0, 0, 0);

test('本人と重複を除いて候補が1人なら、対象に含まれる場合だけ返す', async () => {
  const rank = await buildMemberRanker({}, 1, [1, '2', 2]);
  assert.deepEqual(rank([3, '2', 2, 1], 1), [2]);
  assert.deepEqual(rank([1, 3]), []);
  assert.deepEqual(rank(null), []);
});

async function setup() {
  const db = new InMemoryAdapter();
  const normals = [];
  for (let i = 0; i < 3; i += 1) {
    const user = await db.createUser({ name: `normal${i}` });
    db.users.get(user.id).created_at = new Date(BASE_TIME + i * 1000);
    normals.push(user);
  }
  for (let i = 0; i < 3; i += 1) {
    const user = await db.createUser({ name: `shadow${i}` });
    const stored = db.users.get(user.id);
    stored.shadow = true;
    stored.created_at = new Date(BASE_TIME + (10 + i) * 1000);
  }
  const imposter = await db.createUser({ name: 'imposter0', auth_provider: 'imposter' });
  db.users.get(imposter.id).created_at = new Date(BASE_TIME + 20 * 1000);
  return { db, normals };
}

test('おすすめユーザーは shadow と imposter が新しい側を占有しても適格ユーザーを返す', async () => {
  const { db, normals } = await setup();
  const users = await getRecommendedUsers(db, null, 3);
  assert.deepEqual(
    users.map((user) => user.id).sort((a, b) => a - b),
    normals.map((user) => user.id).sort((a, b) => a - b),
  );
});

test('アダプタのおすすめ取得は除外を LIMIT の前に適用する', async () => {
  const { db, normals } = await setup();
  const users = await db.getRecommendedUsers(3, null);
  assert.equal(users.length, 3);
  assert.deepEqual(
    users.map((user) => user.id).sort((a, b) => a - b),
    normals.map((user) => user.id).sort((a, b) => a - b),
  );
  assert.ok(users.every((user) => !user.shadow && user.auth_provider !== 'imposter'));
});
