'use strict';

// hasBlockedDmMember が、メンバーごとの hasBlockRelationship の逐次判定と
// 全ての組合せで一致することの回帰テスト。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const { hasBlockRelationship } = require('../utils/blockRelationship');
const { hasBlockedDmMember, getVisibleDmUnreadCount } = require('./DmVisibilityService');

test('インポスター人格のブロックは未読数からも除外される', async () => {
  const db = new InMemoryAdapter();
  const viewer = await db.createUser({ scid: 'c6viewer', name: 'C6Viewer', auth_provider: 'scratch' });
  const blockedParent = await db.createUser({ scid: 'c6parent', name: 'C6Parent', auth_provider: 'scratch' });
  const imposter = await db.createUser({
    scid: 'c6imposter',
    name: 'C6Imposter',
    auth_provider: 'imposter',
    settings: { imposter: { parent_id: blockedParent.id, members: [] } },
  });
  await db.toggleBlock(viewer.id, blockedParent.id);
  assert.equal(await hasBlockedDmMember(db, viewer.id, [imposter.id]), true);
  await db.createGroupDm({
    hostId: imposter.id,
    member: [viewer.id, imposter.id],
    unread: { [viewer.id]: 5 },
  });
  assert.equal(await getVisibleDmUnreadCount(db, viewer.id), 0);
});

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
