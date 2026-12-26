'use strict';

// グループを離れたユーザーのタイムライン購読が残り続け、
// 離脱後もグループ投稿の合図が届いてしまうことへの回帰テスト。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const ConnectionManager = require('../services/realtime/ConnectionManager');
const groupsRouter = require('./groups');

const GROUP_ID = '123e4567-e89b-42d3-a456-426614174001';

function fakeSocket() {
  return {
    readyState: 1,
    bufferedAmount: 0,
    sent: [],
    send(message) { this.sent.push(message); },
    terminate() {},
    close() {},
  };
}

async function setup() {
  const db = new InMemoryAdapter();
  const owner = await db.createUser({ name: 'owner' });
  const member = await db.createUser({ name: 'member' });
  const group = await db.createGroup({ id: GROUP_ID, ownerId: owner.id, name: 'g', visibility: 'open' });
  await db.createGroupMembership({ groupId: group.id, userId: owner.id, status: 'active' });
  await db.createGroupMembership({ groupId: group.id, userId: member.id, status: 'active' });

  const realtime = new ConnectionManager();
  const ownerSocket = fakeSocket();
  const memberSocket = fakeSocket();
  realtime.register(owner.id, ownerSocket);
  realtime.register(member.id, memberSocket);
  realtime.subscribeTimeline(owner.id, ownerSocket, `group:${group.id}`);
  realtime.subscribeTimeline(member.id, memberSocket, `group:${group.id}`);

  const session = await new SessionManager({ dbAdapter: db }).createSession(member.id, {});
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.locals.realtime = realtime;
  app.use('/groups', groupsRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return { server, db, realtime, group, owner, member, ownerSocket, memberSocket, token: session.token };
}

async function waitForSubscriptionRemoval(realtime, groupId) {
  const stream = `group:${groupId}`;
  for (let i = 0; i < 100; i += 1) {
    const sockets = realtime.socketsByTimelineStream.get(stream);
    if (!sockets || sockets.size <= 1) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('購読が外れるのを待ちきれなかった');
}

test('脱退したメンバーのグループ購読は外れ、新規投稿の合図が届かなくなる', async (t) => {
  const ctx = await setup();
  t.after(() => ctx.server.close());
  const port = ctx.server.address().port;

  const res = await fetch(`http://127.0.0.1:${port}/groups/${ctx.group.id}/leave`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ctx.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(res.status, 200, JSON.stringify(await res.clone().json().catch(() => ({}))));

  await waitForSubscriptionRemoval(ctx.realtime, ctx.group.id);

  const delivered = await ctx.realtime.publishPostToGroupStream(ctx.group.id, ctx.owner.id, { id: 42 });
  assert.equal(delivered, 0);
  assert.equal(ctx.memberSocket.sent.length, 0);
  // 参加中のオーナー自身は投稿者なので対象外。購読集合にはオーナーだけが残る。
  const remaining = [...(ctx.realtime.socketsByTimelineStream.get(`group:${ctx.group.id}`) || [])];
  assert.deepEqual(remaining, [ctx.ownerSocket]);
});
