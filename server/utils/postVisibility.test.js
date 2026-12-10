'use strict';

// 可視性コンテキストが投稿者から閲覧者へのブロックを事前に集約しても、
// 投稿ごとの判定結果が従来と一致することの回帰テスト。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  createPostVisibilityContext,
  extendPostVisibilityContext,
  canViewPostWithContext,
} = require('./postVisibility');

const VIEWER = { id: 999, block: [555], settings: {} };
const AUTHORS = new Map([
  [100, { id: 100, block: [], settings: {} }],
  [101, { id: 101, block: [999], settings: {} }],
  [102, { id: 102, block: [1, 2], settings: { lock: true } }],
]);

function fakeDb() {
  return {
    async getUserById(id) {
      if (Number(id) === VIEWER.id) return VIEWER;
      return AUTHORS.get(Number(id)) || null;
    },
    async getUsersByIds(ids) {
      return ids.map((id) => AUTHORS.get(Number(id))).filter(Boolean);
    },
    async getFollowRelationshipSnapshot() {
      return { followingIds: [], followerIds: [] };
    },
    async getPostsByIds() { return []; },
  };
}

function post(id, userId) {
  return { id, userId, content: '本文', author: AUTHORS.get(userId) };
}

test('createPostVisibilityContext は著者からのブロックを集約して判定する', async () => {
  const posts = [post(1, 100), post(2, 101), post(3, 102)];
  const context = await createPostVisibilityContext(fakeDb(), posts, VIEWER.id, new Map(AUTHORS));
  assert.equal(canViewPostWithContext(posts[0], context), true);
  assert.equal(canViewPostWithContext(posts[1], context), false);
  // lock 投稿は相互フォローでないため不可視（ブロックとは無関係に従来どおり）
  assert.equal(canViewPostWithContext(posts[2], context), false);
  assert.deepEqual([...context.authorBlockedViewerIds], [101]);
});

test('extendPostVisibilityContext は追加した著者のブロックも集約する', async () => {
  const db = fakeDb();
  const first = [post(1, 100)];
  const base = await createPostVisibilityContext(db, first, VIEWER.id, new Map([[100, AUTHORS.get(100)]]));
  const added = [post(2, 101)];
  const extended = await extendPostVisibilityContext(
    db, base, added, VIEWER.id, new Map([[101, AUTHORS.get(101)]]),
  );
  assert.equal(canViewPostWithContext(added[0], extended), false);
  assert.equal(canViewPostWithContext(first[0], extended), true);
});

test('authorBlockedViewerIds を持たない手組みコンテキストでも従来どおり判定する', () => {
  const context = {
    viewerId: VIEWER.id,
    viewer: VIEWER,
    authorsById: new Map(AUTHORS),
    viewerBlockedIds: new Set([555]),
    followingIds: new Set(),
    followerIds: new Set(),
    replyToAuthorIdsByReplyId: new Map(),
    activeGroupIds: new Set(),
  };
  assert.equal(canViewPostWithContext(post(1, 100), context), true);
  assert.equal(canViewPostWithContext(post(2, 101), context), false);
});
