'use strict';

// 非オーナー管理者がインポスター人格の展開経由で別管理者を禁止でき、
// 解除は名指し人格しか戻らないことへの回帰テスト。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const crypto = require('node:crypto');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const ConnectionManager = require('../services/realtime/ConnectionManager');
const groupsRouter = require('./groups');

const GROUP_ID = '123e4567-e89b-42d3-a456-426614174003';

async function setup() {
  const db = new InMemoryAdapter();
  const owner = await db.createUser({ name: 'owner' });
  const actorAdmin = await db.createUser({ name: 'actorAdmin' });
  const victimAdmin = await db.createUser({ name: 'victimAdmin' });
  const member = await db.createUser({ name: 'member' });
  // victimAdmin を親、member を共同運用者とするインポスター人格。
  const imposter = await db.createUser({
    name: 'imposter',
    auth_provider: 'imposter',
    settings: { imposter: { parent_id: victimAdmin.id, members: [{ user_id: member.id, role: 'editor' }] } },
  });
  const group = await db.createGroup({ id: GROUP_ID, ownerId: owner.id, name: 'g', visibility: 'open' });
  const adminRole = await db.createGroupRole({
    id: crypto.randomUUID(), groupId: group.id, name: 'mod', permissions: ['admin'], isSystem: false, sortOrder: 10,
  });
  const memberRole = await db.createGroupRole({
    id: crypto.randomUUID(), groupId: group.id, name: 'member', permissions: ['post'], isSystem: false, sortOrder: 20,
  });
  await db.createGroupMembership({ groupId: group.id, userId: owner.id, status: 'active' });
  await db.createGroupMembership({ groupId: group.id, userId: actorAdmin.id, roleId: adminRole.id, status: 'active' });
  await db.createGroupMembership({ groupId: group.id, userId: victimAdmin.id, roleId: adminRole.id, status: 'active' });
  await db.createGroupMembership({ groupId: group.id, userId: member.id, roleId: memberRole.id, status: 'active' });
  const sessionManager = new SessionManager({ dbAdapter: db });
  const ownerSession = await sessionManager.createSession(owner.id, {});
  const actorSession = await sessionManager.createSession(actorAdmin.id, {});
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.locals.realtime = new ConnectionManager();
  app.use('/groups', groupsRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return {
    server, db, group, owner, actorAdmin, victimAdmin, member, imposter,
    ownerToken: ownerSession.token, actorToken: actorSession.token,
  };
}

async function membershipStatus(ctx, userId) {
  const membership = await ctx.db.getGroupMembership(ctx.group.id, userId);
  return membership?.status || null;
}

test('非オーナー管理者は展開先の管理者がいる相手を禁止できない', async (t) => {
  const ctx = await setup();
  t.after(() => ctx.server.close());
  const port = ctx.server.address().port;
  const res = await fetch(`http://127.0.0.1:${port}/groups/${ctx.group.id}/members/${ctx.member.id}/ban`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ctx.actorToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(res.status, 403, JSON.stringify(await res.clone().json().catch(() => ({}))));
  assert.equal(await membershipStatus(ctx, ctx.member.id), 'active');
  assert.equal(await membershipStatus(ctx, ctx.victimAdmin.id), 'active');
});

test('オーナーの禁止と解除は展開した全人格に及ぶ', async (t) => {
  const ctx = await setup();
  t.after(() => ctx.server.close());
  const port = ctx.server.address().port;
  const base = `http://127.0.0.1:${port}/groups/${ctx.group.id}/members/${ctx.member.id}`;
  const banRes = await fetch(`${base}/ban`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ctx.ownerToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(banRes.status, 200, JSON.stringify(await banRes.clone().json().catch(() => ({}))));
  assert.equal(await membershipStatus(ctx, ctx.member.id), 'banned');
  assert.equal(await membershipStatus(ctx, ctx.victimAdmin.id), 'banned');
  const unbanRes = await fetch(`${base}/unban`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ctx.ownerToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(unbanRes.status, 200, JSON.stringify(await unbanRes.clone().json().catch(() => ({}))));
  assert.equal(await membershipStatus(ctx, ctx.member.id), 'pending');
  assert.equal(await membershipStatus(ctx, ctx.victimAdmin.id), 'pending');
  assert.equal(await membershipStatus(ctx, ctx.imposter.id), 'pending');
});
