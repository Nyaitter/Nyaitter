'use strict';

// ステージ一覧の has_more が、総数がちょうどページ上限と一致するときに
// 偽陽性にならないことの回帰テスト。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const callsRouter = require('./calls');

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
