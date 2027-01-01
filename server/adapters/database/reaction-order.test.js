'use strict';

// いいね／リポスト／スターしたユーザーの一覧が、他のアダプタと同じく
// 反応時刻の新しい順で返り、時刻フィールドを持つことの回帰テスト。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const InMemoryAdapter = require('./InMemoryAdapter');
const { searchProfileReactionPosts } = require('../../services/OrderedPostSearch');

async function setup() {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'author' });
  const post = await db.createPost({ userId: author.id, content: 'target' });
  const users = [];
  for (let i = 0; i < 5; i += 1) users.push(await db.createUser({ name: `user${i}` }));
  // 反応時刻が単調になるよう、少しずつ間隔を空けて反応する。
  for (const user of users) {
    await db.toggleLike(user.id, post.id);
    await new Promise((resolve) => setTimeout(resolve, 3));
  }
  for (const user of users) {
    await db.repostPost(user.id, post.id);
    await new Promise((resolve) => setTimeout(resolve, 3));
  }
  for (const user of users) {
    await db.toggleStar(user.id, post.id);
    await new Promise((resolve) => setTimeout(resolve, 3));
  }
  return { db, post, expected: [...users].reverse().map((user) => user.id) };
}

test('getLikesOfPost は新しい順で liked_at を持つ', async () => {
  const { db, post, expected } = await setup();
  const likes = await db.getLikesOfPost(post.id, 50, 0);
  assert.deepEqual(likes.map((like) => like.id), expected);
  assert.equal(typeof likes[0].liked_at, 'string');
});

test('getLikesOfPost は offset ページでも新しい順を保つ', async () => {
  const { db, post, expected } = await setup();
  const page = await db.getLikesOfPost(post.id, 2, 2);
  assert.deepEqual(page.map((like) => like.id), expected.slice(2, 4));
});

test('getRepostsOfPost は新しい順で reposted_at を持つ', async () => {
  const { db, post, expected } = await setup();
  const reposts = await db.getRepostsOfPost(post.id, 50, 0);
  assert.deepEqual(reposts.map((repost) => repost.id), expected);
  assert.equal(typeof reposts[0].reposted_at, 'string');
});

test('getStarsOfPost は新しい順で starred_at を持つ', async () => {
  const { db, post, expected } = await setup();
  const stars = await db.getStarsOfPost(post.id, 50);
  assert.deepEqual(stars.map((star) => star.id), expected);
  assert.equal(typeof stars[0].starred_at, 'string');
});

test('反応のページ取得は必要な候補だけを可視性判定する', async (t) => {
  const db = new InMemoryAdapter();
  const owner = await db.createUser({ name: 'owner' });
  const author = await db.createUser({ name: 'author' });
  const ids = [];
  for (let i = 0; i < 64; i++) {
    const { id } = await db.createPost({ userId: author.id, content: '本文' });
    await db.toggleLike(owner.id, id);
    await db.toggleStar(owner.id, id);
    const date = new Date(Date.UTC(2026, 0, 1, 0, 0, (i * 23) % 64)).toISOString();
    db.likes.set(`${owner.id}:${id}`, date);
    db.stars.set(`${owner.id}:${id}`, date);
    ids.push(id);
  }
  const visible = t.mock.method(db, '_isPostHiddenFromViewerForList');
  const expected = ids.toSorted((a, b) => db.likes.get(`${owner.id}:${b}`).localeCompare(db.likes.get(`${owner.id}:${a}`)));
  for (const [section, method] of [['likes', 'getLikeIds'], ['stars', 'getStarIds']]) {
    visible.mock.resetCalls();
    const reactions = db[section];
    reactions.get = t.mock.fn(reactions.get.bind(reactions));
    const options = { viewerId: owner.id, limit: 3, offset: 4 };
    assert.deepEqual(await db[method](owner.id, options), expected.slice(4, 7));
    assert.equal(visible.mock.callCount(), 7);
    assert.equal(reactions.get.mock.callCount(), ids.length);
    reactions.get.mock.resetCalls();

    const window = await db.orderedSearchWindow({ ...options, profileReaction: { ownerId: owner.id, section } });
    assert.deepEqual(window.points.map((point) => point.id), expected.slice(0, 3));
    assert.ok(window.more);
    assert.equal(reactions.get.mock.callCount(), ids.length);
  }
});

test('深い反応一覧は可視件数で進み、窓をまたいでも並べ直さない', async t => {
  const db = new InMemoryAdapter();
  const ids = Array.from({ length: 5200 }, (_, i) => i + 1);
  for (const id of ids) {
    db.posts.set(id, { id, userId: 2, content: id > 5100 ? '猫又' : '又猫',
      visibility: id % 50 === 0 ? 'private' : 'public' });
  }
  const sort = t.mock.method(db, '_orderedReactions');
  for (const [section, index] of [['likes', db.likedPostIdsByUser], ['stars', db.starredPostIdsByUser]]) {
    index.set(1, new Set(ids.toReversed()));
    for (const id of ids) db[section].set(`1:${id}`, id <= 5107 ? '2026-01-01' : null);
    const expected = ids.filter(id => id % 50 !== 0);
    const read = options => searchProfileReactionPosts(db, {
      viewerId: null, ownerId: 1, section, limit: 5, query: '', offset: 0, ...options,
    });
    sort.mock.resetCalls();
    const page = await read({ offset: 5000 });
    assert.deepEqual(page.ids, expected.slice(5000, 5005));
    assert.ok(page.has_more && page.next_cursor);
    assert.equal(sort.mock.callCount(), 2); // 件数確認と本取得
    assert.deepEqual((await read({ cursor: page.next_cursor })).ids, expected.slice(5005, 5010));
    assert.deepEqual((await read({ offset: 5094 })).ids, expected.slice(5094));
    const sparse = await read({ query: '猫又' });
    assert.deepEqual(sparse.ids, []);
    assert.ok(sparse.has_more && sparse.next_cursor);
    const resumed = await read({ query: '猫又', cursor: sparse.next_cursor });
    assert.deepEqual(resumed.ids, []);
    assert.ok(resumed.has_more && resumed.next_cursor);
    assert.deepEqual((await read({ query: '猫又', cursor: resumed.next_cursor })).ids, [5101, 5102, 5103, 5104, 5105]);
  }
});
