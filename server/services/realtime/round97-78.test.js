'use strict';

// ラウンド97 候補78: 購読の再検証を、投稿1件ずつの取り直しからバッチ化する。
// グループ・投稿者の両経路で getPostsByIds を1回にし、可視性コンテキストも
// 閲覧者ごとに1回だけ作る。判定結果は1件ずつの見直しと同じこと。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const ConnectionManager = require('./ConnectionManager');
const InMemoryAdapter = require('../../adapters/database/InMemoryAdapter');

function fakeSocket() {
  return {
    readyState: 1,
    bufferedAmount: 0,
    sent: [],
    send(message) { this.sent.push(message); },
    terminate() {},
  };
}

const COUNTED_METHODS = [
  'getPostsByIds',
  'getPostAuthorsByIds',
  'getUserById',
  'getFollowRelationshipSnapshot',
  'getViewerRelationshipSnapshot',
  'getUserGroupIds',
];

function countingDb(db) {
  const counts = {};
  for (const name of COUNTED_METHODS) counts[name] = 0;
  for (const name of COUNTED_METHODS) {
    const original = db[name];
    if (typeof original !== 'function') continue;
    db[name] = function (...args) {
      counts[name] += 1;
      return original.apply(db, args);
    };
  }
  return {
    db,
    counts,
    reset() { for (const name of COUNTED_METHODS) counts[name] = 0; },
  };
}

function subscriptionSnapshot(manager) {
  const out = {};
  for (const postId of [...manager.socketsByPostId.keys()].sort((a, b) => a - b)) {
    out[postId] = manager.socketsByPostId.get(postId).size;
  }
  return out;
}

async function buildGroupFixture(postCount = 50) {
  const db = new InMemoryAdapter();
  const groupId = '123e4567-e89b-42d3-a456-426614174000';
  const author = await db.createUser({ name: 'author', settings: { lock: true } });
  const viewers = [];
  for (let i = 0; i < 3; i += 1) viewers.push(await db.createUser({ name: `viewer${i}` }));
  await db.toggleFollow(viewers[0].id, author.id);
  await db.toggleFollow(author.id, viewers[0].id);
  await db.createGroup({ id: groupId, ownerId: author.id, name: 'g1' });
  for (const viewer of [viewers[0], viewers[1]]) {
    await db.createGroupMembership({ groupId, userId: viewer.id, status: 'active' });
  }
  const posts = [];
  for (let i = 0; i < postCount; i += 1) {
    posts.push(await db.createPost({ userId: author.id, content: `g post ${i}`, groupId }));
  }
  const manager = new ConnectionManager();
  const sockets = viewers.map((viewer) => {
    const socket = fakeSocket();
    manager.register(viewer.id, socket);
    manager.setPostSubscriptions(viewer.id, socket, posts.map((post) => post.id));
    return socket;
  });
  return { db, manager, sockets, posts, groupId, author, viewers };
}

async function buildAuthorFixture(postCount = 30) {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'author', settings: { lock: true } });
  const viewers = [];
  for (let i = 0; i < 2; i += 1) viewers.push(await db.createUser({ name: `viewer${i}` }));
  await db.toggleFollow(viewers[0].id, author.id);
  await db.toggleFollow(author.id, viewers[0].id);
  const posts = [];
  for (let i = 0; i < postCount; i += 1) {
    posts.push(await db.createPost({ userId: author.id, content: `post ${i}` }));
  }
  const manager = new ConnectionManager();
  const sockets = viewers.map((viewer) => {
    const socket = fakeSocket();
    manager.register(viewer.id, socket);
    manager.setPostSubscriptions(viewer.id, socket, posts.map((post) => post.id));
    return socket;
  });
  return { db, manager, sockets, posts, author, viewers };
}

test('グループ再検証は投稿を1回で取り直し、閲覧者ごとの判定を1回にまとめる', async () => {
  const { db, manager, posts, groupId } = await buildGroupFixture();
  const counted = countingDb(db);
  await manager.getSubscribedGroupPostIds(groupId, counted.db);
  counted.reset();

  const removed = await manager.revalidateGroupPostSubscriptions(groupId, counted.db);
  assert.equal(removed, 50);
  assert.equal(counted.counts.getPostsByIds, 1);
  assert.equal(counted.counts.getUserById, 3);
  assert.equal(counted.counts.getPostAuthorsByIds, 3);
  assert.equal(counted.counts.getViewerRelationshipSnapshot, 3);
  assert.equal(counted.counts.getUserGroupIds, 3);
  const snapshot = subscriptionSnapshot(manager);
  assert.equal(Object.keys(snapshot).length, 50);
  for (const post of posts) assert.equal(snapshot[post.id], 2);
});

test('グループ再検証の結果は1件ずつの見直しと同じ', async () => {
  const batch = await buildGroupFixture();
  const single = await buildGroupFixture();

  const batchRemoved = await batch.manager.revalidateGroupPostSubscriptions(batch.groupId, batch.db);
  let singleRemoved = 0;
  for (const post of single.posts) {
    singleRemoved += await single.manager.revalidatePostSubscriptions(post.id, single.db);
  }
  assert.equal(batchRemoved, singleRemoved);
  assert.deepEqual(subscriptionSnapshot(batch.manager), subscriptionSnapshot(single.manager));
});

test('投稿者再検証も投稿を1回で取り直す', async () => {
  const { db, manager, posts, author } = await buildAuthorFixture();
  const counted = countingDb(db);
  const removed = await manager.revalidateAuthorPostSubscriptions(author.id, counted.db);
  assert.equal(removed, 30);
  assert.equal(counted.counts.getPostsByIds, 1);
  const snapshot = subscriptionSnapshot(manager);
  assert.equal(Object.keys(snapshot).length, 30);
  for (const post of posts) assert.equal(snapshot[post.id], 1);
});

test('投稿者再検証の結果は1件ずつの見直しと同じ', async () => {
  const batch = await buildAuthorFixture();
  const single = await buildAuthorFixture();

  const batchRemoved = await batch.manager.revalidateAuthorPostSubscriptions(batch.author.id, batch.db);
  let singleRemoved = 0;
  for (const post of single.posts) {
    singleRemoved += await single.manager.revalidatePostSubscriptions(post.id, single.db);
  }
  assert.equal(batchRemoved, singleRemoved);
  assert.deepEqual(subscriptionSnapshot(batch.manager), subscriptionSnapshot(single.manager));
});

test('knownPostIds 付きのグループ再検証は削除済み投稿の購読も外す', async () => {
  const { db, manager, posts, groupId } = await buildGroupFixture(3);
  const counted = countingDb(db);
  await db.adminDeletePost(posts[2].id);
  counted.reset();

  const removed = await manager.revalidateGroupPostSubscriptions(
    groupId,
    counted.db,
    posts.map((post) => post.id),
  );
  // 削除済み投稿の3本 + 不参加の閲覧者の残り2件。
  assert.equal(removed, 5);
  assert.equal(counted.counts.getPostsByIds, 1);
  const snapshot = subscriptionSnapshot(manager);
  assert.equal(Object.keys(snapshot).length, 2);
  for (const post of posts.slice(0, 2)) assert.equal(snapshot[post.id], 2);
});

test('単一ポストの見直しは取得済み投稿を渡すと取り直さない', async () => {
  const { db, manager, posts } = await buildGroupFixture(1);
  const counted = countingDb(db);
  const post = await counted.db.getPostsByIds([posts[0].id]).then((rows) => rows[0]);
  counted.reset();

  const removed = await manager.revalidatePostSubscriptions(posts[0].id, counted.db, post);
  assert.equal(removed, 1);
  assert.equal(counted.counts.getPostsByIds, 0);
});

test('単一ポストの見直しは投稿が消えていれば全購読を外す', async () => {
  const { db, manager, posts } = await buildGroupFixture(1);
  await db.adminDeletePost(posts[0].id);
  const removed = await manager.revalidatePostSubscriptions(posts[0].id, db);
  assert.equal(removed, 3);
  assert.equal(manager.socketsByPostId.has(posts[0].id), false);
});
