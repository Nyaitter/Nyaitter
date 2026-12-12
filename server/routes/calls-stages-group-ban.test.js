'use strict';

// グループステージ作成が禁止された人格を見逃すことへの回帰テスト。
// 作成者本人が有効なメンバーでも、同一人物の別人格が禁止されていれば作れない。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const callsRouter = require('./calls');

const GROUP_ID = '123e4567-e89b-42d3-a456-426614174005';

async function setup() {
  const db = new InMemoryAdapter();
  const owner = await db.createUser({ name: 'owner' });
  const parent = await db.createUser({ name: 'parent' });
  const creator = await db.createUser({
    name: 'creator',
    auth_provider: 'imposter',
    settings: { imposter: { parent_id: parent.id, members: [] } },
  });
  const plainCreator = await db.createUser({ name: 'plainCreator' });
  const group = await db.createGroup({ id: GROUP_ID, ownerId: owner.id, name: 'g', visibility: 'open' });
  await db.createGroupMembership({ groupId: group.id, userId: owner.id, status: 'active' });
  await db.createGroupMembership({ groupId: group.id, userId: creator.id, status: 'active' });
  await db.createGroupMembership({ groupId: group.id, userId: plainCreator.id, status: 'active' });
  await db.createGroupMembership({ groupId: group.id, userId: parent.id, status: 'banned' });
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('/calls', callsRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const tokenFor = async (userId) => (await new SessionManager({ dbAdapter: db }).createSession(userId, {})).token;
  return { db, server, group, creator, plainCreator, tokenFor };
}

async function createStage(ctx, token, groupId) {
  return fetch(`http://127.0.0.1:${ctx.server.address().port}/calls/stages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'stage', visibility: 'group', group_id: groupId }),
  });
}

test('別人格が禁止されている作成者はグループステージを作れない', async (t) => {
  const ctx = await setup();
  t.after(() => ctx.server.close());
  const res = await createStage(ctx, await ctx.tokenFor(ctx.creator.id), ctx.group.id);
  assert.equal(res.status, 403, await res.text());
});

test('禁止された人格がない作成者はグループステージを作れる', async (t) => {
  const ctx = await setup();
  t.after(() => ctx.server.close());
  const res = await createStage(ctx, await ctx.tokenFor(ctx.plainCreator.id), ctx.group.id);
  const text = await res.text();
  assert.equal(res.status, 201, text);
  const body = JSON.parse(text);
  assert.ok(body.stage?.id, 'ステージが作られる');
});
