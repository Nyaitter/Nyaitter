'use strict';

// グループ権限チェックが書き込みロックの外にあると、降格と操作の競合で
// 古い権限のまま操作が通ってしまうことへの回帰テスト。ロック保持中に
// 降格が入った場合、ロック待ちの操作は降格後の権限で判定されなければならない。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const crypto = require('node:crypto');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const ConnectionManager = require('../services/realtime/ConnectionManager');
const groupsRouter = require('./groups');

const GROUP_ID = '123e4567-e89b-42d3-a456-426614174002';

async function setup() {
  const db = new InMemoryAdapter();
  const owner = await db.createUser({ name: 'owner' });
  const admin = await db.createUser({ name: 'admin' });
  const target = await db.createUser({ name: 'target' });
  const group = await db.createGroup({ id: GROUP_ID, ownerId: owner.id, name: 'g', visibility: 'open' });
  const adminRole = await db.createGroupRole({
    id: crypto.randomUUID(), groupId: group.id, name: 'mod', permissions: ['admin'], isSystem: false, sortOrder: 10,
  });
  const memberRole = await db.createGroupRole({
    id: crypto.randomUUID(), groupId: group.id, name: 'member', permissions: ['post'], isSystem: false, sortOrder: 20,
  });
  await db.createGroupMembership({ groupId: group.id, userId: owner.id, status: 'active' });
  await db.createGroupMembership({ groupId: group.id, userId: admin.id, roleId: adminRole.id, status: 'active' });
  const sessionManager = new SessionManager({ dbAdapter: db });
  const ownerSession = await sessionManager.createSession(owner.id, {});
  const adminSession = await sessionManager.createSession(admin.id, {});
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.locals.realtime = new ConnectionManager();
  app.use('/groups', groupsRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return {
    server, db, group, owner, admin, target, memberRole,
    ownerToken: ownerSession.token, adminToken: adminSession.token,
  };
}

test('ロック待ちの間に降格された管理者のロール作成は403になる', async (t) => {
  const ctx = await setup();
  t.after(() => ctx.server.close());
  const port = ctx.server.address().port;
  const base = `http://127.0.0.1:${port}/groups/${ctx.group.id}`;

  // 招待作成をロック内で止め、グループの書き込みロックを保持させる。
  let releaseBlock;
  let blockEntered = false;
  const originalGetGroupInvites = ctx.db.getGroupInvites.bind(ctx.db);
  ctx.db.getGroupInvites = async (...args) => {
    if (!blockEntered) {
      blockEntered = true;
      await new Promise((resolve) => { releaseBlock = resolve; });
    }
    return originalGetGroupInvites(...args);
  };
  t.after(() => { ctx.db.getGroupInvites = originalGetGroupInvites; });

  const invitePromise = fetch(`${base}/invites`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ctx.ownerToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ user_id: ctx.target.id }),
  });
  for (let i = 0; i < 100 && !blockEntered; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(blockEntered, true, '招待作成がロック内で止まらなかった');

  // 管理者によるロール作成をロック待ちに並べる。
  const rolePromise = fetch(`${base}/roles`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ctx.adminToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'auditor', permissions: ['post'] }),
  });
  await new Promise((resolve) => setTimeout(resolve, 100));

  // ロック待ちの間に管理者を降格する。
  await ctx.db.updateGroupMembership(ctx.group.id, ctx.admin.id, { roleId: ctx.memberRole.id });

  releaseBlock();
  const inviteRes = await invitePromise;
  assert.equal(inviteRes.status, 201, JSON.stringify(await inviteRes.clone().json().catch(() => ({}))));

  const roleRes = await rolePromise;
  assert.equal(roleRes.status, 403, JSON.stringify(await roleRes.clone().json().catch(() => ({}))));
});
