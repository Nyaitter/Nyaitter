'use strict';

// グループの投稿はグループの一覧から閲覧し、廃止した全体タイムラインには混ぜない。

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
  const group = await db.createGroup({ id: GROUP_ID, ownerId: owner.id, name: 'g', visibility: 'private' });
  for (const user of [owner, author, member]) {
    await db.createGroupMembership({ groupId: group.id, userId: user.id, status: 'active' });
  }
  await db.toggleFollow(member.id, author.id);
  await db.toggleFollow(author.id, member.id);
  const groupPost = await db.createPost({ userId: author.id, content: 'group hello', groupId: group.id, announcement: true });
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

async function timelineIds(ctx, tab) {
  const res = await fetch(`http://127.0.0.1:${ctx.server.address().port}/posts/page?mode=timeline&tab=${tab}&limit=30`, {
    headers: { authorization: `Bearer ${ctx.token}` },
  });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  return (body.posts || []).map((post) => Number(post.id));
}

test('脱退前後を問わずグループ投稿は通常タイムラインに混ざらない', async (t) => {
  const ctx = await setup();
  t.after(() => ctx.server.close());
  for (const tab of ['following', 'friends', 'foryou', 'announce']) {
    const before = await timelineIds(ctx, tab);
    assert.ok(!before.includes(Number(ctx.groupPost.id)), '所属グループでも通常一覧に混ざらない');
  }

  const groupPath = `http://127.0.0.1:${ctx.server.address().port}/groups/${ctx.group.id}/posts`;
  const groupHeaders = { authorization: `Bearer ${ctx.token}` };
  const groupBefore = await fetch(groupPath, { headers: groupHeaders });
  assert.equal(groupBefore.status, 200);
  assert.ok((await groupBefore.json()).posts.some(post => Number(post.id) === Number(ctx.groupPost.id)));
  const leave = await fetch(`http://127.0.0.1:${ctx.server.address().port}/groups/${ctx.group.id}/leave`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ctx.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(leave.status, 200, await leave.text());

  const groupAfter = await fetch(groupPath, { headers: groupHeaders });
  assert.equal(groupAfter.status, 404);
  for (const tab of ['following', 'friends', 'foryou', 'announce']) {
    const after = await timelineIds(ctx, tab);
    assert.ok(!after.includes(Number(ctx.groupPost.id)), '脱退後はグループ投稿が見えない');
  }
});
