'use strict';

// 第84ラウンドC: ブロック関係のある相手へプレゼンスを返さず、
// ホストとブロック関係のある相手をスペース／ステージ／グループ招待で使えないようにする。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const usersRouter = require('./users');
const spacesRouter = require('./spaces');
const callsRouter = require('./calls');
const groupsRouter = require('./groups');

async function startApp(t, db, mount) {
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  mount(app);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
}

async function headers(db, userId) {
  const session = await new SessionManager({ dbAdapter: db }).createSession(userId, {});
  return { authorization: `Bearer ${session.token}`, 'content-type': 'application/json' };
}

test('ブロック関係のある相手のプレゼンスはオフラインとして返り、ステータステキストも出ない', async (t) => {
  const db = new InMemoryAdapter();
  const viewer = await db.createUser({ name: 'viewer' });
  const blockedByViewer = await db.createUser({ name: 'a' });
  const blocker = await db.createUser({ name: 'b' });
  const other = await db.createUser({ name: 'c' });
  db.users.get(viewer.id).block = [blockedByViewer.id];
  db.users.get(blocker.id).block = [viewer.id];
  for (const user of [viewer, blockedByViewer, blocker, other]) {
    db.users.get(user.id).settings = { presence_status: 'dnd', presence_text: `text-${user.id}` };
  }
  const base = await startApp(t, db, (app) => {
    app.locals.realtime = {
      getPresenceStates: (ids) => new Map(ids.map((id) => [id, 'online'])),
    };
    app.use('/users', usersRouter);
  });
  const res = await fetch(`${base}/users/presence`, {
    method: 'POST',
    headers: await headers(db, viewer.id),
    body: JSON.stringify({ user_ids: [viewer.id, blockedByViewer.id, blocker.id, other.id] }),
  });
  assert.equal(res.status, 200);
  const { presence } = await res.json();
  assert.deepEqual(presence[blockedByViewer.id], { state: 'offline' });
  assert.deepEqual(presence[blocker.id], { state: 'offline' });
  assert.deepEqual(presence[viewer.id], { state: 'dnd', text: `text-${viewer.id}` });
  assert.deepEqual(presence[other.id], { state: 'dnd', text: `text-${other.id}` });
});

test('ホストとブロック関係のある相手はスペース詳細を取得できない', async (t) => {
  const db = new InMemoryAdapter();
  const host = await db.createUser({ name: 'host' });
  const blocked = await db.createUser({ name: 'blocked' });
  db.users.get(host.id).block = [blocked.id];
  const space = await db.createSpace({
    ownerId: host.id,
    name: 'stage',
    visibility: 'public',
    stage_settings: JSON.stringify({ version: 1, status: 'live', speaker_ids: [] }),
  });
  await db.createSpaceMember({ spaceId: space.id, userId: blocked.id, role: 'member' });
  const base = await startApp(t, db, (app) => app.use('/spaces', spacesRouter));
  const res = await fetch(`${base}/spaces/${space.id}`, { headers: await headers(db, blocked.id) });
  assert.equal(res.status, 403);
  const hostRes = await fetch(`${base}/spaces/${space.id}`, { headers: await headers(db, host.id) });
  assert.equal(hostRes.status, 200);
});

test('ブロック関係のある相手をステージへ招待・スピーカー指定できない', async (t) => {
  const db = new InMemoryAdapter();
  const host = await db.createUser({ name: 'host' });
  const blocked = await db.createUser({ name: 'blocked' });
  const blocker = await db.createUser({ name: 'blocker' });
  db.users.get(host.id).block = [blocked.id];
  db.users.get(blocker.id).block = [host.id];
  const base = await startApp(t, db, (app) => {
    app.locals.calls = {
      rooms: new Map(),
      async updateStage(id, fn) {
        const space = await db.getSpaceById(id);
        const settings = JSON.parse(space.stage_settings);
        await fn(space, settings);
        return db.updateSpace(id, { stage_settings: JSON.stringify(settings) });
      },
    };
    app.use('/calls', callsRouter);
  });
  const hostHeaders = await headers(db, host.id);
  for (const body of [
    { name: 's', invite_ids: [blocked.id] },
    { name: 's', speaker_ids: [blocker.id] },
  ]) {
    const res = await fetch(`${base}/calls/stages`, {
      method: 'POST', headers: hostHeaders, body: JSON.stringify(body),
    });
    assert.equal(res.status, 403, JSON.stringify(await res.clone().json().catch(() => ({}))));
  }
  assert.equal((await db.listSpaces({ limit: 10, offset: 0 })).length, 0);

  const created = await fetch(`${base}/calls/stages`, {
    method: 'POST', headers: hostHeaders, body: JSON.stringify({ name: 'ok' }),
  });
  assert.equal(created.status, 201);
  const stage = (await created.json()).stage;
  const patched = await fetch(`${base}/calls/stages/${stage.id}`, {
    method: 'PATCH', headers: hostHeaders, body: JSON.stringify({ invite_ids: [blocked.id] }),
  });
  assert.equal(patched.status, 403);
  assert.equal(await db.getSpaceMember(stage.id, blocked.id), null);
});

test('ブロック関係のある相手へグループ招待を送れない', async (t) => {
  const db = new InMemoryAdapter();
  const owner = await db.createUser({ name: 'owner' });
  const blocked = await db.createUser({ name: 'blocked' });
  db.users.get(blocked.id).block = [owner.id];
  const group = await db.createGroup({ id: '123e4567-e89b-42d3-a456-426614174000', ownerId: owner.id, name: 'g', visibility: 'open' });
  await db.createGroupMembership({ groupId: group.id, userId: owner.id, status: 'active' });
  const base = await startApp(t, db, (app) => app.use('/groups', groupsRouter));
  const res = await fetch(`${base}/groups/${group.id}/invites`, {
    method: 'POST',
    headers: await headers(db, owner.id),
    body: JSON.stringify({ user_id: blocked.id }),
  });
  assert.equal(res.status, 403, JSON.stringify(await res.clone().json().catch(() => ({}))));
  assert.deepEqual(await db.getGroupInvites({ inviteeId: blocked.id, status: 'pending' }), []);
});

test('スペースのボイス参加・購読・シグナリングはホストや相手とのブロック関係で止まる', async () => {
  const { createSpaceMessageHandler } = require('../services/realtime/spaceMessageHandler');
  const db = new InMemoryAdapter();
  const host = await db.createUser({ name: 'host' });
  const blocked = await db.createUser({ name: 'blocked' });
  const peer = await db.createUser({ name: 'peer' });
  const member = await db.createUser({ name: 'member' });
  db.users.get(host.id).block = [blocked.id];
  db.users.get(peer.id).block = [member.id];
  const space = await db.createSpace({
    ownerId: host.id,
    name: 'stage',
    visibility: 'public',
    stage_settings: JSON.stringify({ version: 1, status: 'live', speaker_ids: [] }),
  });
  const channel = await db.createSpaceChannel({ spaceId: space.id, name: 'voice', kind: 'voice' });
  for (const user of [blocked, peer, member]) {
    await db.createSpaceMember({ spaceId: space.id, userId: user.id, role: 'member' });
  }
  const calls = [];
  const handler = createSpaceMessageHandler({
    getDb: () => db,
    cachedLookup: (key, loader) => loader(),
    realtimeConnections: {
      subscribeToSpace: (...args) => calls.push(['subscribe', ...args]),
      unsubscribeFromSpace: (...args) => calls.push(['unsubscribe', ...args]),
      joinSpaceVoice: (...args) => { calls.push(['join', ...args.slice(0, 3)]); return []; },
      leaveSpaceVoice: (...args) => { calls.push(['leave', ...args]); return []; },
      updateSpaceVoiceState: (...args) => calls.push(['state', ...args.slice(0, 3)]),
      relaySpaceSignal: (...args) => calls.push(['signal', ...args.slice(0, 4)]),
    },
  });
  const socket = () => {
    const sent = [];
    return { readyState: 1, sent, send: (raw) => sent.push(JSON.parse(raw)) };
  };

  // ホストにブロックされたメンバーは参加も購読もできないが、退出はできる。
  await handler(socket(), blocked.id, { type: 'space:join_voice', spaceId: space.id, channelId: channel.id });
  await handler(socket(), blocked.id, { type: 'space:subscribe', spaceId: space.id });
  await handler(socket(), blocked.id, { type: 'space:signal', spaceId: space.id, channelId: channel.id, toUserId: host.id, data: {} });
  assert.deepEqual(calls, []);
  await handler(socket(), blocked.id, { type: 'space:leave_voice', spaceId: space.id, channelId: channel.id });
  assert.deepEqual(calls.map((call) => call[0]), ['leave']);
  calls.length = 0;

  // ホストとブロック関係がなくても、シグナリング先とブロック関係があれば中継しない。
  await handler(socket(), member.id, { type: 'space:signal', spaceId: space.id, channelId: channel.id, toUserId: peer.id, data: {} });
  assert.deepEqual(calls, []);
  await handler(socket(), member.id, { type: 'space:signal', spaceId: space.id, channelId: channel.id, toUserId: host.id, data: {} });
  await handler(socket(), member.id, { type: 'space:join_voice', spaceId: space.id, channelId: channel.id });
  assert.deepEqual(calls.map((call) => call[0]), ['signal', 'join']);
});
