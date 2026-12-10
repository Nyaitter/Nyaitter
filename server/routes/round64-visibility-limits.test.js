'use strict';

// 第64ラウンドC: スレッド・返信の可視性、ステージ・グループ招待の総量上限、
// 検索除外著者の全体配信。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const { createGroupWithDefaultRoles } = require('../services/GroupService');
const ConnectionManager = require('../services/realtime/ConnectionManager');
const config = require('../config');
const postsRouter = require('./posts');
const callsRouter = require('./calls');
const groupsRouter = require('./groups');

async function startApp(t, db, mounts) {
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  for (const [path, router] of mounts) app.use(path, router);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => server.close());
  return { app, base: `http://127.0.0.1:${server.address().port}` };
}

async function authHeaders(db, userId) {
  const session = await new SessionManager({ dbAdapter: db }).createSession(userId, {});
  return { authorization: `Bearer ${session.token}`, 'content-type': 'application/json' };
}

test('見えない親へのスレッドと返信一覧は404で、見える祖先のずれも起きない', async (t) => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'author' });
  const other = await db.createUser({ name: 'other' });
  const viewer = await db.createUser({ name: 'viewer' });
  const locked = await db.createPost({ userId: author.id, content: 'locked root', lock: true });
  const reply = await db.createPost({ userId: other.id, content: 'visible reply', replyTo: locked.id });
  const grandchild = await db.createPost({ userId: other.id, content: 'visible grandchild', replyTo: reply.id });
  const { base } = await startApp(t, db, [['/posts', postsRouter]]);
  const headers = await authHeaders(db, viewer.id);

  const threadRes = await fetch(`${base}/posts/${locked.id}/thread`, { headers });
  assert.equal(threadRes.status, 404);
  const repliesRes = await fetch(`${base}/posts/${locked.id}/replies`, { headers });
  assert.equal(repliesRes.status, 404);

  // 見える返信を起点にすると、見えない祖先だけが落ちて本人がずれない。
  const replyThreadRes = await fetch(`${base}/posts/${reply.id}/thread`, { headers });
  assert.equal(replyThreadRes.status, 200);
  const replyThread = await replyThreadRes.json();
  assert.equal(Number(replyThread.post.id), Number(reply.id));
  assert.deepEqual(replyThread.ancestors, []);
  assert.deepEqual(replyThread.replies.map((post) => Number(post.id)), [Number(grandchild.id)]);
});

test('ステージ招待は参加記録の総量上限を超えて作れない', async (t) => {
  const db = new InMemoryAdapter();
  const owner = await db.createUser({ name: 'owner' });
  const invitees = [];
  for (let i = 0; i < 4; i += 1) invitees.push(await db.createUser({ name: `invitee${i}` }));
  const space = await db.createSpace({
    ownerId: owner.id,
    name: 'stage',
    visibility: 'public',
    stage_settings: JSON.stringify({ version: 1, status: 'live', speaker_ids: [], allow_guest_join: false }),
  });
  await db.createSpaceMember({ spaceId: space.id, userId: invitees[0].id, role: 'member' });
  const { app, base } = await startApp(t, db, [['/calls', callsRouter]]);
  const { CallService } = require('../services/CallService');
  app.locals.calls = new CallService(new ConnectionManager(), () => db, { recover: false });
  const headers = await authHeaders(db, owner.id);
  const previous = config.limits.spaceMaxMembers;
  config.limits.spaceMaxMembers = 2;
  t.after(() => { config.limits.spaceMaxMembers = previous; });

  const over = await fetch(`${base}/calls/stages/${space.id}`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ invite_ids: [invitees[1].id, invitees[2].id] }),
  });
  assert.equal(over.status, 409);
  assert.equal((await db.listSpaceMembers(space.id, { limit: 10 })).length, 1);

  const within = await fetch(`${base}/calls/stages/${space.id}`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ invite_ids: [invitees[1].id] }),
  });
  assert.equal(within.status, 200);
  assert.equal((await db.listSpaceMembers(space.id, { limit: 10 })).length, 2);
});

test('グループの保留中招待は総量上限を超えて作れない', async (t) => {
  const db = new InMemoryAdapter();
  const owner = await db.createUser({ name: 'owner' });
  const first = await db.createUser({ name: 'first' });
  const second = await db.createUser({ name: 'second' });
  const group = await createGroupWithDefaultRoles(db, { ownerId: owner.id, name: 'group' });
  const { base } = await startApp(t, db, [['/groups', groupsRouter]]);
  const headers = await authHeaders(db, owner.id);
  const previous = config.limits.groupMaxPendingInvites;
  config.limits.groupMaxPendingInvites = 1;
  t.after(() => { config.limits.groupMaxPendingInvites = previous; });

  const one = await fetch(`${base}/groups/${group.id}/invites`, {
    method: 'POST', headers, body: JSON.stringify({ user_id: first.id }),
  });
  assert.equal(one.status, 201);
  const two = await fetch(`${base}/groups/${group.id}/invites`, {
    method: 'POST', headers, body: JSON.stringify({ user_id: second.id }),
  });
  assert.equal(two.status, 409);
  const pending = await db.getGroupInvites({ groupId: group.id, status: 'pending', limit: 10 });
  assert.equal(pending.length, 1);
});

test('検索除外の著者の新着は全体とおすすめへ配信されない', async () => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'author' });
  await db.setUserStatus(author.id, { shadow: true });
  const viewer = await db.createUser({ name: 'viewer' });
  const post = await db.createPost({ userId: author.id, content: 'hello', tags: ['cat'] });
  const manager = new ConnectionManager();
  const sent = [];
  const socket = { readyState: 1, bufferedAmount: 0, send: (data) => sent.push(JSON.parse(data)) };
  manager.register(viewer.id, socket);
  manager.subscribeTimeline(viewer.id, socket, 'all');
  manager.subscribeTimeline(viewer.id, socket, 'foryou');
  db.getUserRecommendationProfile = async () => ({ follows: [author.id], affinities: [], genreAffinities: [], blockedAuthors: [] });

  assert.equal(await manager.publishPostToAllStream(author.id, db, post), 0);
  assert.equal(await manager.publishPostToForyouStream(author.id, db, post), 0);
  assert.deepEqual(sent, []);
});
