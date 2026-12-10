'use strict';

// hasBlockedDmMember が、メンバーごとの hasBlockRelationship の逐次判定と
// 全ての組合せで一致することの回帰テスト。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const { hasBlockRelationship } = require('../utils/blockRelationship');
const { hasBlockedDmMember } = require('./DmVisibilityService');

async function sequential(db, userId, memberIds) {
  for (const memberId of new Set((memberIds || []).map(Number))) {
    if (memberId === Number(userId)) continue;
    if (await hasBlockRelationship(db, userId, memberId)) return true;
  }
  return false;
}

test('hasBlockedDmMember は逐次判定と一致する', async () => {
  const db = new InMemoryAdapter();
  const users = [];
  for (let i = 0; i < 6; i += 1) {
    users.push(await db.createUser({ scid: `bv${i}`, name: `BV${i}`, auth_provider: 'scratch' }));
  }
  await db.toggleBlock(users[0].id, users[1].id);
  await db.toggleBlock(users[2].id, users[0].id);
  const cases = [
    [users[0].id, [users[1].id, users[3].id]],
    [users[0].id, [users[2].id]],
    [users[0].id, [users[3].id, users[4].id]],
    [users[0].id, [users[0].id, users[5].id]],
    [users[0].id, []],
    [users[0].id, [999999, users[3].id]],
    [users[0].id, [999999, users[1].id]],
    [users[3].id, [users[0].id, users[1].id, users[2].id]],
    [users[0].id, null],
    [users[0].id, [users[1].id, users[1].id]],
  ];
  for (const [userId, memberIds] of cases) {
    assert.equal(
      await hasBlockedDmMember(db, userId, memberIds),
      await sequential(db, userId, memberIds),
      `user=${userId} members=${JSON.stringify(memberIds)}`,
    );
  }
});
