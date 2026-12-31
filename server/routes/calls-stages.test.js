'use strict';

// ステージ一覧の has_more が、総数がちょうどページ上限と一致するときに
// 偽陽性にならないことの回帰テスト。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const callsRouter = require('./calls');
const { CallService } = require('../services/CallService');

const BASE_TIME = Date.UTC(2026, 0, 1, 0, 0, 0);

async function setup(stageCount) {
  const db = new InMemoryAdapter();
  const owner = await db.createUser({ name: 'owner' });
  for (let i = 0; i < stageCount; i += 1) {
    await db.createSpace({
      ownerId: owner.id,
      name: `stage${i}`,
      visibility: 'public',
      stage_settings: JSON.stringify({ version: 1, status: 'live', speaker_ids: [], allow_guest_join: false }),
      createdAt: new Date(BASE_TIME + i * 1000),
    });
  }
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('/calls', callsRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return server;
}

async function getStages(server, offset) {
  const res = await fetch(`http://127.0.0.1:${server.address().port}/calls/stages?offset=${offset}`);
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  return body;
}

test('stages は総数がちょうど100件なら has_more が false になる', async (t) => {
  const server = await setup(100);
  t.after(() => server.close());
  const page = await getStages(server, 0);
  assert.equal(page.stages.length, 100);
  assert.equal(page.has_more, false);
});

test('stages は101件あると has_more が true で次ページに1件届く', async (t) => {
  const server = await setup(101);
  t.after(() => server.close());
  const page1 = await getStages(server, 0);
  assert.equal(page1.stages.length, 100);
  assert.equal(page1.has_more, true);
  const page2 = await getStages(server, 100);
  assert.equal(page2.stages.length, 1);
  assert.equal(page2.has_more, false);
});

test('stages は100件未満なら has_more が false になる', async (t) => {
  const server = await setup(50);
  t.after(() => server.close());
  const page = await getStages(server, 0);
  assert.equal(page.stages.length, 50);
  assert.equal(page.has_more, false);
});

async function setupMixedStages({ endedCount, liveCount }) {
  const db = new InMemoryAdapter();
  const owner = await db.createUser({ name: 'owner' });
  let seq = 0;
  const liveIds = [];
  const addStage = async (status) => {
    seq += 1;
    const space = await db.createSpace({
      ownerId: owner.id,
      name: `stage${seq}`,
      visibility: 'public',
      stage_settings: JSON.stringify({ version: 1, status, speaker_ids: [], allow_guest_join: false }),
      createdAt: new Date(BASE_TIME + seq * 1000),
    });
    if (status === 'live') liveIds.push(space.id);
    return space;
  };
  // 開催中は古い側、終了済みは新しい側に置く。
  for (let i = 0; i < liveCount; i += 1) await addStage('live');
  for (let i = 0; i < endedCount; i += 1) await addStage('ended');
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('/calls', callsRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return { server, liveIds };
}

test('stages は終了済みが新しい側を占有しても空ページにならない', async (t) => {
  const { server, liveIds } = await setupMixedStages({ endedCount: 120, liveCount: 30 });
  t.after(() => server.close());
  const page = await getStages(server, 0);
  assert.deepEqual(page.stages.map((s) => s.id), [...liveIds].reverse());
  assert.equal(page.has_more, false);
});

test('stages は offset が表示可能なステージ基準で重複なく全ページに到達できる', async (t) => {
  const { server, liveIds } = await setupMixedStages({ endedCount: 100, liveCount: 150 });
  t.after(() => server.close());
  const page1 = await getStages(server, 0);
  assert.equal(page1.stages.length, 100);
  assert.equal(page1.has_more, true);
  const page2 = await getStages(server, 100);
  assert.equal(page2.stages.length, 50);
  assert.equal(page2.has_more, false);
  const all = [...page1.stages, ...page2.stages].map((s) => s.id);
  assert.deepEqual(all, [...liveIds].reverse());
});

const SessionManager = require('../services/auth/SessionManager');

async function setupStageCreate(inviteCount) {
  const db = new InMemoryAdapter();
  const owner = await db.createUser({ name: 'owner' });
  const inviteIds = [];
  for (let i = 0; i < inviteCount; i += 1) {
    const user = await db.createUser({ name: `invitee${i}` });
    inviteIds.push(user.id);
  }
  let singleCalls = 0;
  const originalSingle = db.getUserById.bind(db);
  db.getUserById = async (...args) => { singleCalls += 1; return originalSingle(...args); };
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('/calls', callsRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const session = await new SessionManager({ dbAdapter: db }).createSession(owner.id, {});
  return { db, server, inviteIds, token: session.token, countSingle: () => singleCalls, resetSingle: () => { singleCalls = 0; } };
}

async function postStage(ctx, body) {
  const res = await fetch(`http://127.0.0.1:${ctx.server.address().port}/calls/stages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${ctx.token}` },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

test('ステージ作成の招待先確認は一括取得で済み、招待通知とメンバーが従来どおり作られる', async (t) => {
  const ctx = await setupStageCreate(10);
  t.after(() => ctx.server.close());
  ctx.resetSingle();
  const { status, body } = await postStage(ctx, { name: 'stage', invite_ids: ctx.inviteIds, speaker_ids: [] });
  assert.equal(status, 201, JSON.stringify(body));
  assert.ok(ctx.countSingle() <= 3, `getUserById は招待人数分呼ばれない (actual: ${ctx.countSingle()})`);
  for (const inviteId of ctx.inviteIds) {
    const member = await ctx.db.getSpaceMember(body.stage.id, inviteId);
    assert.ok(member, '招待先がメンバーになる');
    const notifications = await ctx.db.getNotifications(inviteId, 50, 0);
    assert.equal(notifications.filter((n) => n.type === 'stage_invite').length, 1, '招待通知が1件届く');
  }
});

test('ステージ作成は存在しない招待先を従来どおり400で弾く', async (t) => {
  const ctx = await setupStageCreate(1);
  t.after(() => ctx.server.close());
  const { status } = await postStage(ctx, { name: 'stage', invite_ids: [999999001], speaker_ids: [] });
  assert.equal(status, 400);
});

test('stages はグループ限定と参加済み非公開を表示し、所属確認をステージごとに繰り返さない', async (t) => {
  const db = new InMemoryAdapter();
  const owner = await db.createUser({ name: 'owner' });
  const viewer = await db.createUser({ name: 'viewer' });
  const group = await db.createGroup({ id: 'group-a', ownerId: owner.id, name: 'g', visibility: 'open' });
  await db.createGroupMembership({ groupId: group.id, userId: viewer.id, status: 'active' });
  const otherGroup = await db.createGroup({ id: 'group-b', ownerId: owner.id, name: 'g2', visibility: 'open' });
  let seq = 0;
  const add = async (opts) => {
    seq += 1;
    return db.createSpace({
      ownerId: owner.id, name: `stage${seq}`, visibility: 'public',
      stage_settings: JSON.stringify({ version: 1, status: 'live', speaker_ids: [], allow_guest_join: false }),
      createdAt: new Date(BASE_TIME + seq * 1000), ...opts,
    });
  };
  for (let i = 0; i < 5; i += 1) await add({ visibility: 'group', groupId: group.id });
  for (let i = 0; i < 3; i += 1) {
    const space = await add({ visibility: 'private' });
    await db.createSpaceMember({ spaceId: space.id, userId: viewer.id, role: 'member' });
  }
  await add({ visibility: 'group', groupId: otherGroup.id });
  await add({ visibility: 'private' });
  let membershipCalls = 0;
  let spaceMemberCalls = 0;
  const originalMembership = db.getGroupMembership.bind(db);
  const originalSpaceMember = db.getSpaceMember.bind(db);
  db.getGroupMembership = async (...args) => { membershipCalls += 1; return originalMembership(...args); };
  db.getSpaceMember = async (...args) => { spaceMemberCalls += 1; return originalSpaceMember(...args); };
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('/calls', callsRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => server.close());
  const session = await new SessionManager({ dbAdapter: db }).createSession(viewer.id, {});
  const res = await fetch(`http://127.0.0.1:${server.address().port}/calls/stages?offset=0`, {
    headers: { authorization: `Bearer ${session.token}` },
  });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  assert.equal(body.stages.length, 8);
  assert.equal(body.stages.filter((stage) => stage.joined).length, 3);
  assert.equal(membershipCalls, 0, '所属グループは取得済み集合で判定する');
  assert.equal(spaceMemberCalls, 0, '参加済みスペースは取得済み集合で判定する');
});

test('ステージ検索は同じ所有者を一度検査し、各リクエストでブロックを確認する', async (t) => {
  const db = new InMemoryAdapter();
  const owner = await db.createUser({ name: 'owner' });
  const viewer = await db.createUser({ name: 'viewer' });
  for (let i = 0; i < 150; i += 1) {
    await db.createSpace({
      ownerId: owner.id, name: 'stage', visibility: 'public',
      stage_settings: { version: 1, status: 'live' },
    });
  }
  let blockReads = 0;
  const getBlocks = db.getUsersBlockListsByIds.bind(db);
  db.getUsersBlockListsByIds = async (ids) => {
    blockReads += 1;
    return getBlocks(ids);
  };
  const request = await setupCallReads(t, db, viewer);
  const page = await request('/stages?offset=120');
  assert.equal(page.status, 200);
  assert.equal(page.body.stages.length, 30);
  assert.equal(page.body.has_more, false);
  t.diagnostic(`stage list block reads: ${blockReads}`);
  assert.equal(blockReads, 1);

  await db.toggleBlock(owner.id, viewer.id);
  const blocked = await request('/stages');
  assert.equal(blocked.status, 200);
  assert.deepEqual(blocked.body.stages, []);
});

async function setupCallReads(t, db, viewer) {
  const calls = new CallService(null, () => db, { recover: false });
  const app = express();
  app.locals.dbAdapter = db;
  app.locals.calls = calls;
  app.use('/calls', callsRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => server.close());
  const session = await new SessionManager({ dbAdapter: db }).createSession(viewer.id, {});
  return Object.assign(async path => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/calls${path}`, {
      headers: { authorization: `Bearer ${session.token}` },
    });
    return { status: res.status, body: await res.json() };
  }, { calls });
}

test('ステージ詳細とDM通話は参加者と表示用の利用者を一括取得し、権限を確認する', async (t) => {
  const db = new InMemoryAdapter();
  const owner = await db.createUser({ name: 'owner' });
  const viewer = await db.createUser({ name: 'viewer' });
  const parent = await db.createUser({ name: 'parent' });
  const pending = await db.createUser({
    name: 'pending',
    auth_provider: 'imposter',
    settings: { imposter: { parent_id: parent.id, members: [] } },
  });
  const stage = await db.createSpace({
    ownerId: owner.id, name: 'stage', visibility: 'private',
    stage_settings: { version: 1, status: 'live' },
  });
  const dm = await db.createGroupDm({
    hostId: owner.id, member: [owner.id, viewer.id, pending.id], accepted: [owner.id, viewer.id],
  });
  const request = await setupCallReads(t, db, viewer);
  const room = new Map([owner, viewer].map(user => [user.id, { user_id: user.id, name: user.name }]));
  request.calls.rooms.set(`stage:${stage.id}`, room);
  request.calls.rooms.set(`dm:${dm.id}`, room);
  assert.equal((await request(`/stages/${stage.id}`)).status, 403);
  await db.createSpaceMember({ spaceId: stage.id, userId: viewer.id, role: 'member' });

  const userReads = [];
  const getUser = db.getUserById.bind(db);
  db.getUserById = async (id, ...args) => {
    if (id === owner.id) userReads.push([id]);
    return getUser(id, ...args);
  };
  const getUsers = db.getUsersByIds.bind(db);
  db.getUsersByIds = async (ids) => {
    userReads.push(ids);
    return getUsers(ids);
  };

  const detail = await request(`/stages/${stage.id}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.body.host.name, owner.name);
  assert.deepEqual(detail.body.participants.map(user => user.user_id), [owner.id, viewer.id]);
  assert.ok(detail.body.host.display_ranks?.trust);
  assert.deepEqual(detail.body.participants[0].display_ranks, detail.body.host.display_ranks);
  t.diagnostic(`stage detail user reads: ${userReads.length}`);
  const stageReads = userReads.splice(0);

  const call = await request(`/dm/${dm.id}`);
  assert.equal(call.status, 200);
  assert.deepEqual(call.body.members.map(user => user.id), [owner.id, viewer.id]);
  assert.deepEqual(call.body.participants.map(user => user.user_id), [owner.id, viewer.id]);
  assert.deepEqual(call.body.participants[0].display_ranks, call.body.members[0].display_ranks);
  t.diagnostic(`DM call user reads: ${userReads.length}`);

  await db.toggleBlock(parent.id, viewer.id);
  assert.equal((await request(`/dm/${dm.id}`)).status, 403);
  await db.toggleBlock(owner.id, viewer.id);
  assert.equal((await request(`/stages/${stage.id}`)).status, 403);
  assert.deepEqual(stageReads, [[owner.id, viewer.id]]);
  assert.deepEqual(userReads, [[owner.id, viewer.id]]);
});
