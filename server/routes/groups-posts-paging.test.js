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
  return { server, token: session.token, visibleIds, db, viewer, other };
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

for (const mode of ['all', 'announcements', 'recommended']) {
  test(`グループ投稿（${mode}）はグループ・所属・ロールを一度だけ取得する`, async (t) => {
    const ctx = await setup({ blockedCount: 0, visibleCount: 2, announcements: mode === 'announcements' });
    t.after(() => ctx.server.close());
    const { db, viewer } = ctx;
    await db.updateGroup(GROUP_ID, { visibility: 'private' });
    const role = await db.createGroupRole({ id: 'mod', groupId: GROUP_ID, name: 'mod', permissions: ['admin'] });
    await db.updateGroupMembership(GROUP_ID, viewer.id, { roleId: role.id });
    const group = t.mock.method(db, 'getGroupById');
    const membership = t.mock.method(db, 'getGroupMembership');
    const roleById = t.mock.method(db, 'getGroupRoleById');
    const groups = t.mock.method(db, 'getGroupsByIds');
    const states = t.mock.method(db, 'getGroupMembershipStatesForUser');

    const { posts } = await getPosts(ctx, { mode });
    assert.deepEqual(posts.map(post => post.id), [...ctx.visibleIds].reverse());
    for (const post of posts) {
      assert.deepEqual(post.group, { id: GROUP_ID, name: 'g', icon_data: null, can_moderate: true });
    }
    assert.equal(group.mock.callCount(), 1);
    assert.equal(membership.mock.callCount(), 1);
    assert.equal(roleById.mock.callCount(), 1);
    assert.equal(groups.mock.callCount(), 0);
    assert.equal(states.mock.callCount(), 0);
  });
}

test('ロール一覧から取得した一般メンバーにはモデレート権限を付けない', async (t) => {
  const ctx = await setup({ blockedCount: 0, visibleCount: 1 });
  t.after(() => ctx.server.close());
  const { db, viewer } = ctx;
  const role = await db.createGroupRole({ id: 'member', groupId: GROUP_ID, name: 'member', permissions: ['post'] });
  await db.updateGroupMembership(GROUP_ID, viewer.id, { roleId: role.id });
  db.getGroupRoleById = undefined;
  const roles = t.mock.method(db, 'getGroupRoles');
  const { posts } = await getPosts(ctx, {});
  assert.equal(posts[0].group.can_moderate, false);
  assert.equal(roles.mock.callCount(), 1);
});

for (const batch of ['成功', '失敗', '未対応']) {
  test(`別グループの引用は参照先のグループと所属だけを追加取得する（一括取得${batch}）`, async (t) => {
    const ctx = await setup({ blockedCount: 0, visibleCount: 0 });
    t.after(() => ctx.server.close());
    const { db, viewer, other } = ctx;
    const target = await db.createGroup({ id: 'target', name: 'target', ownerId: viewer.id });
    await db.createGroupMembership({ groupId: target.id, userId: viewer.id, status: 'active' });
    const original = await db.createPost({ userId: viewer.id, groupId: target.id, content: 'original' });
    await db.createPost({ userId: other.id, groupId: GROUP_ID, content: 'quote', repostTo: original.id });
    const group = t.mock.method(db, 'getGroupById');
    const membership = t.mock.method(db, 'getGroupMembership');
    if (batch === '未対応') {
      db.getGroupsByIds = undefined;
      db.getGroupMembershipStatesForUser = undefined;
    } else if (batch === '失敗') {
      const fail = async () => { throw new Error('batch failed'); };
      t.mock.method(db, 'getGroupsByIds', fail);
      t.mock.method(db, 'getGroupMembershipStatesForUser', fail);
    } else {
      t.mock.method(db, 'getGroupsByIds', async () => [target]);
      t.mock.method(db, 'getGroupMembershipStatesForUser');
    }

    const { posts } = await getPosts(ctx, {});
    assert.equal(posts[0].group.can_moderate, false);
    assert.equal(posts[0].reposted_post.group.id, target.id);
    assert.equal(posts[0].reposted_post.group.can_moderate, true);
    if (batch !== '未対応') {
      assert.deepEqual(db.getGroupsByIds.mock.calls.map(call => call.arguments[0]), [[target.id]]);
      assert.deepEqual(db.getGroupMembershipStatesForUser.mock.calls.map(call => call.arguments[1]), [[target.id]]);
    }
    const individualIds = batch === '成功' ? [GROUP_ID] : [GROUP_ID, target.id];
    assert.deepEqual(group.mock.calls.map(call => call.arguments[0]), individualIds);
    assert.deepEqual(membership.mock.calls.map(call => call.arguments[0]), individualIds);
  });
}
