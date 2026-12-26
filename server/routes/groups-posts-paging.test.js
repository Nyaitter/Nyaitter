'use strict';

// グループ投稿一覧（通常・お知らせ）で、表示できない投稿が取得窓を占有しても
// 空ページにならず、表示可能な投稿だけを基準に辿れることの回帰テスト。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const groupsRouter = require('./groups');

const GROUP_ID = '123e4567-e89b-42d3-a456-426614174001';
const BASE_TIME = Date.UTC(2026, 0, 1, 0, 0, 0);

async function setup({ blockedCount = 40, visibleCount = 10, announcements = false } = {}) {
  const db = new InMemoryAdapter();
  const viewer = await db.createUser({ name: 'viewer' });
  const blocked = await db.createUser({ name: 'blocked' });
  const other = await db.createUser({ name: 'other' });
  const group = await db.createGroup({ id: GROUP_ID, ownerId: other.id, name: 'g', visibility: 'open' });
  for (const user of [viewer, blocked, other]) {
    await db.createGroupMembership({ groupId: group.id, userId: user.id, status: 'active' });
  }
  await db.toggleBlock(viewer.id, blocked.id);
  let seq = 0;
  const visibleIds = [];
  const addPost = async (userId) => {
    seq += 1;
    const post = await db.createPost({
      userId,
      content: `post ${seq}`,
      groupId: group.id,
      createdAt: new Date(BASE_TIME + seq * 1000),
      ...(announcements ? { groupAnnouncement: true } : {}),
    });
    return post;
  };
  for (let i = 0; i < visibleCount; i += 1) visibleIds.push((await addPost(other.id)).id);
  for (let i = 0; i < blockedCount; i += 1) await addPost(blocked.id);
  const session = await new SessionManager({ dbAdapter: db }).createSession(viewer.id, {});
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('/groups', groupsRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return { server, token: session.token, visibleIds };
}

async function getPosts(ctx, params) {
  const res = await fetch(`http://127.0.0.1:${ctx.server.address().port}/groups/${GROUP_ID}/posts?${new URLSearchParams(params)}`, {
    headers: { authorization: `Bearer ${ctx.token}` },
  });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  return body;
}

async function collectByCursor(ctx, params) {
  const seen = [];
  let cursor = null;
  for (let page = 0; page < 20; page += 1) {
    const body = await getPosts(ctx, cursor ? { ...params, cursor } : params);
    // 表示可能な投稿が残っている間は、空のページが返らない。
    if (seen.length < ctx.visibleIds.length) {
      assert.ok(body.posts.length > 0, '表示可能な投稿が残っているのに空ページが返った');
    }
    seen.push(...body.posts.map((post) => post.id));
    if (!body.has_next) return seen;
    cursor = body.next_cursor;
    assert.ok(cursor, 'has_next のときは next_cursor がある');
  }
  throw new Error('ページングが終わらない');
}

test('グループ投稿はブロック相手の投稿が新しい側を占有しても欠けずに全件辿れる', async (t) => {
  const ctx = await setup({});
  t.after(() => ctx.server.close());
  const seen = await collectByCursor(ctx, { limit: '3' });
  assert.deepEqual(seen, [...ctx.visibleIds].reverse());
});

test('グループ投稿は offset が表示可能な投稿基準で全ページに到達できる', async (t) => {
  const ctx = await setup({});
  t.after(() => ctx.server.close());
  const seen = [];
  for (const offset of [0, 4, 8]) {
    const body = await getPosts(ctx, { limit: '4', offset: String(offset) });
    seen.push(...body.posts.map((post) => post.id));
  }
  assert.deepEqual(seen, [...ctx.visibleIds].reverse());
});

test('グループ投稿は oldest でも表示可能な投稿だけを辿れる', async (t) => {
  const ctx = await setup({});
  t.after(() => ctx.server.close());
  const seen = await collectByCursor(ctx, { limit: '3', order: 'oldest' });
  assert.deepEqual(seen, ctx.visibleIds);
});

test('グループお知らせはブロック相手の投稿が新しい側を占有しても欠けずに全件辿れる', async (t) => {
  const ctx = await setup({ announcements: true });
  t.after(() => ctx.server.close());
  const seen = await collectByCursor(ctx, { limit: '3', mode: 'announcements' });
  assert.deepEqual(seen, [...ctx.visibleIds].reverse());
});
