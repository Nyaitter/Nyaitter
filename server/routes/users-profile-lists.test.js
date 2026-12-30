'use strict';

// プロフィールのいいね／スター一覧とメディア一覧で、表示できない投稿が
// 取得窓を占有しても空ページにならず、表示可能な分だけを基準に
// ページングできることの回帰テスト。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const usersRouter = require('./users');

const BASE_TIME = Date.UTC(2026, 0, 1, 0, 0, 0);
const GROUP_ID = '123e4567-e89b-42d3-a456-426614174010';

async function startApp(db) {
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('/users', usersRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return server;
}

async function get(server, path, token) {
  const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  return body;
}

test('本人のフォロワーとフレンドは一覧の関係を使い、表示順とブロックを保つ', async (t) => {
  const db = new InMemoryAdapter();
  const owner = await db.createUser({ name: 'owner', settings: { show_follow: true, show_follower: true, lock: true } });
  const mutual = await db.createUser({ name: 'mutual' });
  const incoming = await db.createUser({ name: 'incoming' });
  const outgoing = await db.createUser({ name: 'outgoing' });
  const blocked = await db.createUser({ name: 'blocked' });
  const links = [
    [owner, mutual, 1], [mutual, owner, 2], [incoming, owner, 3],
    [owner, outgoing, 5], [blocked, owner, 6],
  ];
  for (const [from, to, time] of links) {
    await db.toggleFollow(from.id, to.id);
    db.follows.set(`${from.id}:${to.id}`, new Date(BASE_TIME + time * 1000).toISOString());
  }
  await db.toggleBlock(owner.id, blocked.id);
  const sessions = new SessionManager({ dbAdapter: db });
  const { token } = await sessions.createSession(owner.id, {});
  const snapshot = t.mock.method(db, 'getFollowRelationshipSnapshot');
  const server = await startApp(db);
  t.after(() => server.close());
  const path = `/users/${owner.id}`;

  const followers = await get(server, `${path}/followers?limit=1`, token);
  assert.deepEqual(followers.followers.map((u) => [u.id, u.follows_viewer]), [[incoming.id, true]]);
  assert.equal(followers.has_more, true);
  const next = await get(server, `${path}/followers?cursor=${encodeURIComponent(followers.next_cursor)}`, token);
  assert.deepEqual(next.followers.map((u) => [u.id, u.follows_viewer]), [[mutual.id, true]]);
  const friends = await get(server, `${path}/friends`, token);
  assert.deepEqual(friends.friends.map((u) => [u.id, u.follows_viewer]), [[mutual.id, true]]);
  assert.equal(snapshot.mock.callCount(), 0);

  const following = await get(server, `${path}/following`, token);
  assert.deepEqual(following.following.map((u) => [u.id, u.follows_viewer]), [[outgoing.id, false], [mutual.id, true]]);
  assert.equal(snapshot.mock.callCount(), 1);
});

async function setupLikes({ pubCount = 0, lockedCount = 0 } = {}) {
  const db = new InMemoryAdapter();
  const liker = await db.createUser({ name: 'liker', settings: { show_like: true, show_star: true } });
  const pub = await db.createUser({ name: 'pub' });
  const locked = await db.createUser({ name: 'locked', settings: { lock: true } });
  let seq = 0;
  const mk = async (author) => {
    seq += 1;
    return db.createPost({ userId: author.id, content: `p${seq}`, createdAt: new Date(BASE_TIME + seq * 1000) });
  };
  const pubPosts = [];
  const lockedPosts = [];
  const order = [...Array(pubCount).fill('p'), ...Array(lockedCount).fill('l')];
  for (const kind of order) {
    const post = await mk(kind === 'l' ? locked : pub);
    (kind === 'l' ? lockedPosts : pubPosts).push(post);
    await db.toggleLike(liker.id, post.id);
    await db.toggleStar(liker.id, post.id);
    const reactedAt = new Date(BASE_TIME + seq * 1000).toISOString();
    db.likes.set(`${liker.id}:${post.id}`, reactedAt);
    db.stars.set(`${liker.id}:${post.id}`, reactedAt);
  }
  return { db, liker, pubPosts, lockedPosts };
}

test('likes は鍵アカウントの投稿が新しい側を占有しても空ページにならない', async (t) => {
  const { db, liker, pubPosts } = await setupLikes({ pubCount: 2, lockedCount: 2 });
  const server = await startApp(db);
  t.after(() => server.close());
  const page1 = await get(server, `/users/${liker.id}/likes?limit=2&offset=0`);
  assert.deepEqual(page1.posts.map((p) => p.id), [...pubPosts].reverse().map((p) => p.id));
  assert.equal(page1.has_more, false);
  const page2 = await get(server, `/users/${liker.id}/likes?limit=2&offset=2`);
  assert.deepEqual(page2.posts, []);
  assert.equal(page2.has_more, false);
});

test('stars は鍵アカウントの投稿が新しい側を占有しても空ページにならない', async (t) => {
  const { db, liker, pubPosts } = await setupLikes({ pubCount: 2, lockedCount: 2 });
  const server = await startApp(db);
  t.after(() => server.close());
  const page1 = await get(server, `/users/${liker.id}/stars?limit=2&offset=0`);
  assert.deepEqual(page1.posts.map((p) => p.id), [...pubPosts].reverse().map((p) => p.id));
  assert.equal(page1.has_more, false);
});

test('likes は offset が表示可能な投稿基準で全ページに到達できる', async (t) => {
  const { db, liker, pubPosts } = await setupLikes({ pubCount: 5, lockedCount: 3 });
  const server = await startApp(db);
  t.after(() => server.close());
  const expected = [...pubPosts].reverse().map((p) => p.id);
  const seen = [];
  const hasMoreSeq = [];
  for (let offset = 0; offset < 6; offset += 2) {
    const page = await get(server, `/users/${liker.id}/likes?limit=2&offset=${offset}`);
    seen.push(...page.posts.map((p) => p.id));
    hasMoreSeq.push(page.has_more);
  }
  assert.deepEqual(seen, expected);
  assert.deepEqual(hasMoreSeq, [true, true, false]);
});

test('likes は取得チャンクを超える非表示分が続いても後続に到達できる', async (t) => {
  const { db, liker, pubPosts } = await setupLikes({ pubCount: 30, lockedCount: 120 });
  const server = await startApp(db);
  t.after(() => server.close());
  const page1 = await get(server, `/users/${liker.id}/likes?limit=30&offset=0`);
  assert.deepEqual(page1.posts.map((p) => p.id), [...pubPosts].reverse().map((p) => p.id));
  assert.equal(page1.has_more, false);
});

test('likes は全て表示可能な通常ケースで従来どおりページングできる', async (t) => {
  const { db, liker, pubPosts } = await setupLikes({ pubCount: 3, lockedCount: 0 });
  const server = await startApp(db);
  t.after(() => server.close());
  const expected = [...pubPosts].reverse().map((p) => p.id);
  const page1 = await get(server, `/users/${liker.id}/likes?limit=2&offset=0`);
  assert.deepEqual(page1.posts.map((p) => p.id), expected.slice(0, 2));
  assert.equal(page1.has_more, true);
  const page2 = await get(server, `/users/${liker.id}/likes?limit=2&offset=2`);
  assert.deepEqual(page2.posts.map((p) => p.id), expected.slice(2));
  assert.equal(page2.has_more, false);
});

test('likes と stars は同時刻の反応を投稿 ID の昇順でページ送りする', async (t) => {
  const { db, liker, pubPosts } = await setupLikes({ pubCount: 4 });
  const [first, second, third, last] = pubPosts.map((post) => post.id);
  const timestamp = new Date(BASE_TIME).toISOString();
  for (const reactions of [db.likes, db.stars]) {
    for (const id of [first, second, third]) reactions.set(`${liker.id}:${id}`, timestamp);
    reactions.set(`${liker.id}:${last}`, null);
  }
  const server = await startApp(db);
  t.after(() => server.close());
  for (const section of ['likes', 'stars']) {
    const url = `/users/${liker.id}/${section}?limit=2`;
    const page1 = await get(server, url);
    assert.deepEqual(page1.posts.map((post) => post.id), [first, second]);
    assert.ok(page1.next_cursor);
    const page2 = await get(server, `${url}&cursor=${encodeURIComponent(page1.next_cursor)}`);
    assert.deepEqual(page2.posts.map((post) => post.id), [third, last]);
    assert.equal(page2.has_more, false);
  }
});

async function setupMedia({ pubCount = 0, groupCount = 0, groupFirst = true } = {}) {
  const db = new InMemoryAdapter();
  const target = await db.createUser({ name: 'target' });
  const owner = await db.createUser({ name: 'gowner' });
  const group = await db.createGroup({ id: GROUP_ID, ownerId: owner.id, name: 'g', visibility: 'private' });
  await db.createGroupMembership({ groupId: group.id, userId: target.id, status: 'active' });
  const att = [{ type: 'image', key: 'k' }];
  let seq = 0;
  const mk = async (groupId) => {
    seq += 1;
    return db.createPost({
      userId: target.id,
      content: `m${seq}`,
      attachments: att,
      groupId: groupId || null,
      createdAt: new Date(BASE_TIME + seq * 1000),
    });
  };
  const pubPosts = [];
  const order = groupFirst
    ? [...Array(pubCount).fill('p'), ...Array(groupCount).fill('g')]
    : [...Array(groupCount).fill('g'), ...Array(pubCount).fill('p')];
  for (const kind of order) {
    const post = await mk(kind === 'g' ? group.id : null);
    if (kind === 'p') pubPosts.push(post);
  }
  return { db, target, pubPosts };
}

test('media は非公開グループの投稿が新しい側を占有しても空ページにならない', async (t) => {
  const { db, target, pubPosts } = await setupMedia({ pubCount: 2, groupCount: 2 });
  const server = await startApp(db);
  t.after(() => server.close());
  const page1 = await get(server, `/users/${target.id}/media?limit=2&offset=0`);
  assert.deepEqual(page1.media_items.map((i) => i.post_id), [...pubPosts].reverse().map((p) => p.id));
  assert.equal(page1.next_cursor, null);
  const page2 = await get(server, `/users/${target.id}/media?limit=2&offset=2`);
  assert.deepEqual(page2.media_items, []);
});

test('media は offset が表示可能な項目基準で全ページに到達できる', async (t) => {
  const { db, target, pubPosts } = await setupMedia({ pubCount: 5, groupCount: 30 });
  const server = await startApp(db);
  t.after(() => server.close());
  const expected = [...pubPosts].reverse().map((p) => p.id);
  const seen = [];
  for (let offset = 0; offset < 6; offset += 2) {
    const page = await get(server, `/users/${target.id}/media?limit=2&offset=${offset}`);
    seen.push(...page.media_items.map((i) => i.post_id));
  }
  assert.deepEqual(seen, expected);
});

test('media は再開カーソルで未返却の表示可能項目を飛ばさない', async (t) => {
  // 新しい順: グループ投稿（非表示）, 公開3件。limit=2 でページが窓の途中で埋まる。
  const { db, target, pubPosts } = await setupMedia({ pubCount: 3, groupCount: 1 });
  const server = await startApp(db);
  t.after(() => server.close());
  const expected = [...pubPosts].reverse().map((p) => p.id);
  const page1 = await get(server, `/users/${target.id}/media?limit=2&offset=0`);
  assert.deepEqual(page1.media_items.map((i) => i.post_id), expected.slice(0, 2));
  assert.ok(page1.next_cursor, '続きがある場合は再開カーソルが返る');
  const page2 = await get(server, `/users/${target.id}/media?limit=2&cursor=${encodeURIComponent(page1.next_cursor)}`);
  assert.deepEqual(page2.media_items.map((i) => i.post_id), expected.slice(2));
  assert.equal(page2.next_cursor, null);
});

test('media は従来形式のカーソルを窓の開始位置として扱う', async (t) => {
  const { db, target, pubPosts } = await setupMedia({ pubCount: 4, groupCount: 0 });
  const server = await startApp(db);
  t.after(() => server.close());
  const expected = [...pubPosts].reverse().map((p) => p.id);
  const firstWindow = await db.getMediaPosts(target.id, 2, 0, null, { withNextCursor: true });
  assert.ok(firstWindow.next_cursor);
  const page = await get(server, `/users/${target.id}/media?limit=15&cursor=${encodeURIComponent(firstWindow.next_cursor)}`);
  assert.deepEqual(page.media_items.map((i) => i.post_id), expected.slice(2));
  assert.equal(page.next_cursor, null);
});
