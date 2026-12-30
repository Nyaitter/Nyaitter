'use strict';

// 可視性コンテキストが投稿者から閲覧者へのブロックを事前に集約しても、
// 投稿ごとの判定結果が従来と一致することの回帰テスト。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  createPostVisibilityContext,
  extendPostVisibilityContext,
  canViewPostWithContext,
  filterDiscoverablePosts,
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

test('ゲストの可視性コンテキストは関係取得を行わない', async () => {
  let calls = 0;
  const db = fakeDb();
  db.getUserById = async () => { calls += 1; return null; };
  db.getFollowRelationshipSnapshot = async () => { calls += 1; return { followingIds: [], followerIds: [] }; };
  db.getViewerRelationshipSnapshot = async () => { calls += 1; return { followingIds: [], followerIds: [], mutedIds: [] }; };
  db.findMutedTargetIds = async () => { calls += 1; return []; };
  const posts = [post(1, 100)];
  const context = await createPostVisibilityContext(db, posts, null, new Map(AUTHORS));
  assert.equal(context.viewerId, null);
  assert.equal(calls, 0);
  assert.equal(canViewPostWithContext(posts[0], context), true);
});

test('フォロー関係とミュートは一括取得1回で集約する', async () => {
  let calls = 0;
  const db = fakeDb();
  db.getViewerRelationshipSnapshot = async (viewerId, authorIds) => {
    calls += 1;
    assert.equal(viewerId, VIEWER.id);
    assert.deepEqual([...authorIds].sort((a, b) => a - b), [100, 101, 102]);
    return { followingIds: [100], followerIds: [100, 101], mutedIds: [102] };
  };
  db.getFollowRelationshipSnapshot = async () => { throw new Error('must not be called'); };
  db.findMutedTargetIds = async () => { throw new Error('must not be called'); };
  const posts = [post(1, 100), post(2, 101), post(3, 102)];
  const context = await createPostVisibilityContext(db, posts, VIEWER.id, new Map(AUTHORS));
  assert.equal(calls, 1);
  assert.deepEqual([...context.followingIds], [100]);
  assert.deepEqual([...context.followerIds].sort((a, b) => a - b), [100, 101]);
  assert.deepEqual([...context.viewerMutedIds], [102]);
});

test('返信先の著者はコンテキスト作成・拡張の1回の取得に含まれる', async () => {
  let authorCalls = 0;
  const parent = { id: 50, userId: 200, content: '親投稿' };
  const db = fakeDb();
  db.getPostAuthorsByIds = async (ids) => {
    authorCalls += 1;
    return ids.map((id) => ({ id: Number(id), block: [], settings: {} })).filter(Boolean);
  };
  db.getPostsByIds = async (ids) => (
    ids.map(Number).includes(parent.id) ? [parent] : []
  );
  const first = [{ id: 1, userId: 100, content: '本文' }];
  const base = await createPostVisibilityContext(db, first, VIEWER.id);
  assert.equal(authorCalls, 1);
  assert.equal(base.authorsById.has(100), true);
  const reply = [{ id: 2, userId: 100, content: '返信', replyTo: parent.id }];
  const extended = await extendPostVisibilityContext(db, base, reply, VIEWER.id);
  assert.equal(authorCalls, 2);
  assert.equal(extended.authorsById.has(200), true);
  assert.equal(canViewPostWithContext(reply[0], extended), true);
});

test('リポスト・引用の元著者と関係は除外判定の後も拡張時に再利用する', async (t) => {
  const db = fakeDb();
  const originals = [{ id: 10, userId: 200 }, { id: 11, userId: 201 }, { id: 12, userId: 202 }];
  const posts = originals.map((original, i) => ({ ...post(i + 1, 100), repostTo: original.id }));
  const context = await createPostVisibilityContext(db, posts, VIEWER.id);
  context.followingIds.add(100);
  db.getPostsByIds = async () => originals;
  db.getPostAuthorsByIds = t.mock.fn(async (ids) => ids.map((id) => ({ id, shadow: id === 200 })));
  db.getViewerRelationshipSnapshot = t.mock.fn(async () => ({
    followingIds: [200], followerIds: [200], mutedIds: [201],
  }));

  const visible = await filterDiscoverablePosts(db, posts, VIEWER.id, context);
  assert.deepEqual(visible, [posts[0], posts[2]]);
  assert.deepEqual(context.relationshipAuthorIds, new Set([100, 200, 201, 202]));
  assert.deepEqual(context.followingIds, new Set([100, 200]));
  assert.deepEqual(context.followerIds, new Set([200]));
  assert.deepEqual(context.viewerMutedIds, new Set([201]));
  assert.deepEqual([...context.authorsById.keys()], [100, 200, 201, 202]);
  await extendPostVisibilityContext(db, context, [...posts, ...originals], VIEWER.id);
  assert.deepEqual(db.getViewerRelationshipSnapshot.mock.calls.map((call) => call.arguments[1]), [[200, 201, 202]]);
  assert.deepEqual(db.getPostAuthorsByIds.mock.calls.map((call) => call.arguments[0]), [[200, 201, 202]]);
});

test('手組みのコンテキストでも既知の関係を保ち、未確認の元著者だけを調べる', async (t) => {
  const db = fakeDb();
  const context = { viewerId: VIEWER.id, relationshipAuthorIds: [101], followingIds: [101], viewerMutedIds: [101] };
  db.getPostsByIds = async () => [post(10, 101), post(11, 102)];
  db.getViewerRelationshipSnapshot = t.mock.fn(async () => ({ followingIds: [102] }));
  const posts = [{ ...post(1, 100), repostTo: 10 }, { ...post(2, 100), repostTo: 11 }];
  assert.deepEqual(await filterDiscoverablePosts(db, posts, VIEWER.id, context), [posts[1]]);
  assert.deepEqual(db.getViewerRelationshipSnapshot.mock.calls.map((call) => call.arguments[1]), [[102]]);
  assert.deepEqual(context.relationshipAuthorIds, new Set([101, 102]));
  assert.deepEqual(context.followingIds, new Set([101, 102]));
  assert.deepEqual(context.followerIds, new Set());
  assert.deepEqual(context.viewerMutedIds, new Set([101]));
  assert.equal(context.authorsById.get(102), AUTHORS.get(102));
});

test('同じ引用元が次の窓に現れても未取得の元投稿だけを取得する', async (t) => {
  const db = fakeDb();
  const originals = new Map([[10, post(10, 100)], [11, post(11, 100)]]);
  db.getPostsByIds = t.mock.fn(async (ids) => ids.map((id) => originals.get(id)).filter(Boolean));
  const first = [{ ...post(1, 100), repostTo: 10 }];
  const second = [{ ...post(2, 100), repostTo: 10 }, { ...post(3, 100), repostTo: 11 }];
  const context = await createPostVisibilityContext(db, first, VIEWER.id);
  const prefetchedPosts = new Map();

  assert.deepEqual(await filterDiscoverablePosts(db, first, VIEWER.id, context, { prefetchedPosts }), first);
  assert.deepEqual(await filterDiscoverablePosts(db, second, VIEWER.id, context, { prefetchedPosts }), second);
  assert.deepEqual(prefetchedPosts, originals);
  assert.deepEqual(db.getPostsByIds.mock.calls.map((call) => call.arguments[0]), [[10], [11]]);
});

test('元著者の関係を取得できなければリポストを通し、関係を確認済みにしない', async () => {
  const db = fakeDb();
  const posts = [{ ...post(1, 100), repostTo: 10 }];
  const context = await createPostVisibilityContext(db, posts, VIEWER.id);
  db.getPostsByIds = async () => [{ ...post(10, 101), author: { id: 101, shadow: true } }];
  delete db.getFollowRelationshipSnapshot;
  db.getFollowIds = async () => { throw new Error('lookup failed'); };

  assert.deepEqual(await filterDiscoverablePosts(db, posts, VIEWER.id, context), posts);
  assert.deepEqual(context.relationshipAuthorIds, new Set([100]));
  assert.equal(context.authorsById.has(101), false);
});

test('ミュート取得に一時失敗した元著者は確認済みにしない', async () => {
  const db = fakeDb();
  db.getViewerRelationshipSnapshot = async () => { throw new Error('batch failed'); };
  db.findMutedTargetIds = async (viewerId, ids) => {
    if (ids.includes(200)) throw new Error('mute failed');
    return [];
  };
  const original = { ...post(10, 200), author: { id: 200, block: [], settings: {} } };
  const posts = [{ ...post(1, 100), repostTo: 10 }];
  const context = await createPostVisibilityContext(db, posts, VIEWER.id);
  db.getPostsByIds = async () => [original];

  assert.deepEqual(await filterDiscoverablePosts(db, posts, VIEWER.id, context), posts);
  assert.equal(context.relationshipAuthorIds.has(200), false);
});
