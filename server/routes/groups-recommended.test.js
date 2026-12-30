'use strict';

// グループ投稿の recommended 表示で、カーソルを辿ると適格な投稿が
// 欠けたり重複したりせず全件に到達できることの回帰テスト。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const groupsRouter = require('./groups');

const GROUP_ID = '123e4567-e89b-42d3-a456-426614174000';
const BASE_TIME = Date.UTC(2026, 0, 1, 0, 0, 0);

async function setup({ authorPosts = 0, ownPosts = 0, ownNewest = false } = {}) {
  const db = new InMemoryAdapter();
  const viewer = await db.createUser({ name: 'viewer' });
  const author = await db.createUser({ name: 'author' });
  const group = await db.createGroup({ id: GROUP_ID, ownerId: author.id, name: 'g', visibility: 'open' });
  await db.createGroupMembership({ groupId: group.id, userId: viewer.id, status: 'active' });
  await db.createGroupMembership({ groupId: group.id, userId: author.id, status: 'active' });

  const eligible = [];
  const allIds = [];
  let seq = 0;
  const addPost = async (userId) => {
    const post = await db.createPost({
      userId,
      content: `post ${seq}`,
      groupId: group.id,
      createdAt: new Date(BASE_TIME + seq * 1000),
    });
    seq += 1;
    // InMemory では行カウンタはマップから同期されるため、両方へ入れる。
    db.likeCountByPost.set(post.id, (seq * 37) % 50);
    db.starCountByPost.set(post.id, (seq * 11) % 7);
    db.repostCountByPost.set(post.id, (seq * 5) % 4);
    db._syncPostRowCounters(post.id);
    allIds.push(post.id);
    if (userId !== viewer.id) eligible.push(post.id);
    return post;
  };
  if (ownNewest) {
    for (let i = 0; i < authorPosts; i += 1) await addPost(author.id);
    for (let i = 0; i < ownPosts; i += 1) await addPost(viewer.id);
  } else {
    const total = authorPosts + ownPosts;
    let ownLeft = ownPosts;
    for (let i = 0; i < total; i += 1) {
      const isOwn = ownLeft > 0 && i % Math.ceil(total / Math.max(ownPosts, 1)) === 0;
      if (isOwn) ownLeft -= 1;
      await addPost(isOwn ? viewer.id : author.id);
    }
  }

  const session = await new SessionManager({ dbAdapter: db }).createSession(viewer.id, {});
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('/groups', groupsRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return { server, token: session.token, eligible, allIds, db, viewer, author };
}

async function fetchPage({ server, token }, params) {
  const port = server.address().port;
  const res = await fetch(`http://127.0.0.1:${port}/groups/${GROUP_ID}/posts?${new URLSearchParams(params)}`, {
    headers: { authorization: `Bearer ${token}` },
  });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  return body;
}

async function collectRecommended(ctx, { limit, cursor = null, beforeId = null, order = null }) {
  const seen = [];
  let pages = 0;
  for (;;) {
    pages += 1;
    assert.ok(pages <= 100, 'ページングが終わらない');
    const params = { mode: 'recommended', limit: String(limit) };
    if (order) params.order = order;
    if (cursor) params.cursor = cursor;
    if (beforeId != null) params.before_id = String(beforeId);
    const body = await fetchPage(ctx, params);
    for (const post of body.posts) seen.push(Number(post.id));
    if (!body.has_next) {
      assert.equal(body.next_cursor, null, 'has_next=false のとき next_cursor は null');
      break;
    }
    assert.ok(body.next_cursor, 'has_next=true のとき next_cursor がある');
    cursor = body.next_cursor;
    beforeId = null;
  }
  return seen;
}

function assertComplete(seen, expectedIds) {
  assert.equal(new Set(seen).size, seen.length, '重複がある');
  assert.deepEqual(new Set(seen), new Set(expectedIds), '到達した投稿の集合が適格な投稿と一致しない');
}

test('recommended は候補窓を超える総数でも全件に到達できる', async (t) => {
  const ctx = await setup({ authorPosts: 90 });
  t.after(() => ctx.server.close());
  const seen = await collectRecommended(ctx, { limit: 20 });
  assertComplete(seen, ctx.eligible);
});

test('recommended は総数が候補窓以下でも先頭ページ以外に到達できる', async (t) => {
  const ctx = await setup({ authorPosts: 50 });
  t.after(() => ctx.server.close());
  const seen = await collectRecommended(ctx, { limit: 20 });
  assertComplete(seen, ctx.eligible);
});

test('recommended は自分の投稿が混ざっても全件に到達できる', async (t) => {
  const ctx = await setup({ authorPosts: 80, ownPosts: 10 });
  t.after(() => ctx.server.close());
  const seen = await collectRecommended(ctx, { limit: 20 });
  assertComplete(seen, ctx.eligible);
});

test('recommended は limit が大きい場合も全件に到達できる', async (t) => {
  const ctx = await setup({ authorPosts: 150 });
  t.after(() => ctx.server.close());
  const seen = await collectRecommended(ctx, { limit: 30 });
  assertComplete(seen, ctx.eligible);
});

test('recommended は自分の投稿だけの窓が続いても後続の適格投稿に到達できる', async (t) => {
  const ctx = await setup({ authorPosts: 30, ownPosts: 250, ownNewest: true });
  t.after(() => ctx.server.close());
  const seen = await collectRecommended(ctx, { limit: 20 });
  assertComplete(seen, ctx.eligible);
});

test('recommended は従来形式のカーソルを窓の開始位置として扱う', async (t) => {
  const ctx = await setup({ authorPosts: 90 });
  t.after(() => ctx.server.close());
  const firstWindow = await fetchPage(ctx, { mode: 'all', limit: '80' });
  assert.ok(firstWindow.next_cursor);
  const windowIds = new Set(firstWindow.posts.map((post) => Number(post.id)));
  const expected = ctx.eligible.filter((id) => !windowIds.has(id));
  const seen = await collectRecommended(ctx, { limit: 20, cursor: firstWindow.next_cursor });
  assertComplete(seen, expected);
});

test('recommended は order=oldest でも全件に到達できる', async (t) => {
  const ctx = await setup({ authorPosts: 50 });
  t.after(() => ctx.server.close());
  const seen = await collectRecommended(ctx, { limit: 10, order: 'oldest' });
  assertComplete(seen, ctx.eligible);
});

test('recommended は order=recommended でも全件に到達できる', async (t) => {
  const ctx = await setup({ authorPosts: 50 });
  t.after(() => ctx.server.close());
  const seen = await collectRecommended(ctx, { limit: 10, order: 'recommended' });
  assertComplete(seen, ctx.eligible);
});

test('recommended は before_id を窓の開始位置として扱う', async (t) => {
  const ctx = await setup({ authorPosts: 90 });
  t.after(() => ctx.server.close());
  const beforeId = ctx.allIds[49];
  const expected = ctx.eligible.filter((id) => id < beforeId);
  const seen = await collectRecommended(ctx, { limit: 20, beforeId });
  assertComplete(seen, expected);
});

test('group recommendations prefer genuine interests to raw repost totals and leave latest alone', async t => {
  const ctx = await setup();
  t.after(() => new Promise(resolve => ctx.server.close(resolve)));
  const at = new Date();
  const add = (content, tags) => ctx.db.createPost({ userId: ctx.author.id, content, groupId: GROUP_ID, tags, createdAt: at });
  const focus = await add('bookbinding', ['bookbinding']);
  const popular = await add('unrelated', ['weather']);
  ctx.db.repostCountByPost.set(popular.id, 10000);
  ctx.db._syncPostRowCounters(popular.id);
  ctx.db._adjustUserKeywordAffinitiesForTags(ctx.viewer.id, ['bookbinding'], 12);
  const { posts } = await fetchPage(ctx, { mode: 'recommended', limit: '2' });
  assert.deepEqual(posts.map(p => p.id), [focus.id, popular.id]);
  const latest = await fetchPage(ctx, { mode: 'all', limit: '2' });
  assert.deepEqual(latest.posts.map(p => p.id), [popular.id, focus.id]);
});
