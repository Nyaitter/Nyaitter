'use strict';

// findBlockedTargetIds が hasBlockRelationship の一括版として完全に一致することの回帰テスト。
// ステージ一覧は所有者とのブロック関係を一覧分まとめて引くため、
// 個別判定と食い違うと参加可否の表示が変わってしまう。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { hasBlockRelationship, findBlockedTargetIds, blocksUser } = require('./blockRelationship');
const { normalizeBlockList } = require('./blockList');
const { authorizeRoom } = require('../services/CallService');

function fakeDb(users, { batchThrows = false, noBatch = false } = {}) {
  const byId = new Map(users.map((user) => [Number(user.id), user]));
  const db = {
    async getUserById(id) { return byId.get(Number(id)) || null; },
  };
  if (!noBatch) {
    db.getUsersByIds = async (ids) => {
      if (batchThrows) throw new Error('batch unavailable');
      return ids.map((id) => byId.get(Number(id))).filter(Boolean);
    };
  }
  return db;
}

const USERS = [
  { id: 1, block: [2, 99] },   // 2 をブロック。99 は存在しないユーザー
  { id: 2, block: [] },
  { id: 3, block: [1] },       // 1 をブロック
  { id: 4, block: [4] },       // 自己ブロックは正規化で落ちる
  { id: 5, block: [1, 3] },
];

test('findBlockedTargetIds は hasBlockRelationship の個別判定と一致する', async () => {
  for (const options of [{}, { batchThrows: true }, { noBatch: true }]) {
    const db = fakeDb(USERS, options);
    for (const viewer of USERS) {
      const targets = [1, 2, 3, 4, 5, 99, viewer.id];
      const blocked = await findBlockedTargetIds(db, viewer.id, targets);
      for (const target of targets) {
        const expected = target !== viewer.id && await hasBlockRelationship(db, viewer.id, target);
        assert.equal(blocked.has(target), expected, `viewer=${viewer.id} target=${target} options=${JSON.stringify(options)}`);
      }
    }
  }
});

test('blocksUser は normalizeBlockList 経由の判定と一致する', () => {
  const users = [
    { id: 1, block: [99, 2, 2, 7] },
    { id: 2, block: [] },
    { id: 3, block: [3] },
    { id: 4, block: 'not-an-array' },
    { id: 5, block: ['6', 1.5, -1, null] },
    { id: 6 },
  ];
  for (const user of users) {
    for (const target of [1, 2, 3, 5, 6, 7, 99, 0, -1, null, undefined, '2']) {
      const expected = normalizeBlockList(user.block, user.id).includes(Number(target));
      assert.equal(blocksUser(user, target), expected, `user=${user.id} target=${target}`);
    }
  }
  assert.equal(blocksUser(null, 1), false);
});

test('findBlockedTargetIds は空・不正な入力で空集合を返す', async () => {
  const db = fakeDb(USERS);
  assert.equal((await findBlockedTargetIds(db, 1, [])).size, 0);
  assert.equal((await findBlockedTargetIds(db, 1, null)).size, 0);
  assert.equal((await findBlockedTargetIds(db, null, [2])).size, 0);
  assert.equal((await findBlockedTargetIds(db, 1, [1])).size, 0);
  assert.equal((await findBlockedTargetIds({}, 1, [2])).size, 0);
});

const STAGE_SPACE = {
  id: '123e4567-e89b-42d3-a456-426614174000',
  name: 'stage',
  description: '',
  owner_id: 2,
  visibility: 'public',
  stage_settings: JSON.stringify({ version: 1, status: 'live', allow_guest_join: false, speaker_ids: [] }),
};

function stageDb() {
  return {
    async getSpaceById() { return STAGE_SPACE; },
    async getSpaceMember() { return null; },
    async getUserById() { return null; },
  };
}

test('authorizeRoom は prefetchedBlockedIds がある場合その集合で判定する', async () => {
  const db = stageDb();
  await assert.rejects(
    authorizeRoom(db, 'stage', STAGE_SPACE.id, 1, { prefetchedBlockedIds: new Set([2]) }),
    (error) => error.statusCode === 403,
  );
  const info = await authorizeRoom(db, 'stage', STAGE_SPACE.id, 1, { prefetchedBlockedIds: new Set() });
  assert.equal(info.kind, 'stage');
});

test('ブロック判定は射影取得を優先し、存在しないIDを単件で取り直さない', async () => {
  const calls = [];
  const db = {
    async getUsersBlockListsByIds(ids) {
      calls.push(['blockLists', ids]);
      return ids.filter((id) => id === 1).map((id) => ({ id, block: [2] }));
    },
    async getUsersByIds() { calls.push(['users']); throw new Error('使われないはず'); },
    async getUserById(id) { calls.push(['single', id]); return { id, block: [] }; },
  };
  assert.equal(await hasBlockRelationship(db, 1, 99), false);
  assert.deepEqual([...await findBlockedTargetIds(db, 1, [2, 99])], [2]);
  assert.deepEqual(calls.map(([kind]) => kind), ['blockLists', 'blockLists']);
});

test('射影取得が失敗したら全項目の一括取得へ後退する', async () => {
  const db = {
    async getUsersBlockListsByIds() { throw new Error('unavailable'); },
    async getUsersByIds(ids) { return ids.map((id) => ({ id, block: id === 2 ? [1] : [] })); },
    async getUserById() { throw new Error('使われないはず'); },
  };
  assert.equal(await hasBlockRelationship(db, 1, 2), true);
});
