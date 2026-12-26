'use strict';

// グループ脱退後もタイムラインキャッシュにグループ投稿が残ることへの
// 回帰テスト。脱退・禁止で閲覧者のキャッシュを無効化する。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const postsRouter = require('./posts');
const groupsRouter = require('./groups');

const GROUP_ID = '123e4567-e89b-42d3-a456-426614174006';

async function setup() {
  const db = new InMemoryAdapter();
  const owner = await db.createUser({ name: 'owner' });
  const author = await db.createUser({ name: 'author' });
  const member = await db.createUser({ name: 'member' });
  const group = await db.createGroup({ id: GROUP_ID, ownerId: owner.id, name: 'g', visibility: 'open' });
  for (const user of [owner, author, member]) {
    await db.createGroupMembership({ groupId: group.id, userId: user.id, status: 'active' });
  }
  const groupPost = await db.createPost({ userId: author.id, content: 'group hello', groupId: group.id });
  const session = await new SessionManager({ dbAdapter: db }).createSession(member.id, {});
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('/posts', postsRouter);
  app.use('/groups', groupsRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return { db, server, token: session.token, group, groupPost };
}

async function timelineIds(ctx) {
  const res = await fetch(`http://127.0.0.1:${ctx.server.address().port}/posts/page?mode=timeline&tab=all&limit=30`, {
    headers: { authorization: `Bearer ${ctx.token}` },
  });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  return (body.posts || []).map((post) => Number(post.id));
}

test('脱退したグループの投稿はタイムラインから消える', async (t) => {
  const ctx = await setup();
  t.after(() => ctx.server.close());
  const before = await timelineIds(ctx);
  assert.ok(before.includes(Number(ctx.groupPost.id)), '脱退前はグループ投稿が見える');

  const leave = await fetch(`http://127.0.0.1:${ctx.server.address().port}/groups/${ctx.group.id}/leave`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ctx.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(leave.status, 200, await leave.text());

  const after = await timelineIds(ctx);
  assert.ok(!after.includes(Number(ctx.groupPost.id)), '脱退後はグループ投稿が見えない');
});
