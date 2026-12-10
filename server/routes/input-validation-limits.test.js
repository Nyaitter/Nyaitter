'use strict';

// 作成経路では上限が効いていた項目が、別の作成・更新経路では上限なしに
// 保存できてしまったことへの回帰テスト。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const config = require('../config');
const groupsRouter = require('./groups');
const spacesRouter = require('./spaces');

async function setup() {
  const db = new InMemoryAdapter();
  const owner = await db.createUser({ name: 'owner' });
  const session = await new SessionManager({ dbAdapter: db }).createSession(owner.id, {});
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('/groups', groupsRouter);
  app.use('/spaces', spacesRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const call = async (method, path, body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method,
      headers: { authorization: `Bearer ${session.token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };
  return { db, owner, server, call };
}

test('グループ作成でも説明の長さ上限が効く', async (t) => {
  const ctx = await setup();
  t.after(() => ctx.server.close());
  const limit = config.limits.groupDescriptionLength;

  const atLimit = await ctx.call('POST', '/groups', { name: 'g1', description: 'a'.repeat(limit), visibility: 'open' });
  assert.equal(atLimit.status, 201, JSON.stringify(atLimit.body));

  const overLimit = await ctx.call('POST', '/groups', { name: 'g2', description: 'a'.repeat(limit + 1), visibility: 'open' });
  assert.equal(overLimit.status, 400, JSON.stringify(overLimit.body));
});

test('グループ作成で不正な公開範囲は公開グループとして作られず拒否される', async (t) => {
  const ctx = await setup();
  t.after(() => ctx.server.close());

  const invalid = await ctx.call('POST', '/groups', { name: 'g', description: '', visibility: 'bogus-value' });
  assert.equal(invalid.status, 400, JSON.stringify(invalid.body));

  const omitted = await ctx.call('POST', '/groups', { name: 'g', description: '' });
  assert.equal(omitted.status, 201, JSON.stringify(omitted.body));
  assert.equal(omitted.body.group.visibility, 'open');

  const restricted = await ctx.call('POST', '/groups', { name: 'g', description: '', visibility: 'invite' });
  assert.equal(restricted.status, 201, JSON.stringify(restricted.body));
  assert.equal(restricted.body.group.visibility, 'invite');
});

test('ロール改名でも名前の長さ上限と同名チェックが効く', async (t) => {
  const ctx = await setup();
  t.after(() => ctx.server.close());
  const limit = config.limits.groupRoleNameLength;

  const group = await ctx.call('POST', '/groups', { name: 'g', description: '', visibility: 'open' });
  assert.equal(group.status, 201, JSON.stringify(group.body));
  const groupId = group.body.group.id;
  const first = await ctx.call('POST', `/groups/${groupId}/roles`, { name: 'first', permissions: [] });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const second = await ctx.call('POST', `/groups/${groupId}/roles`, { name: 'second', permissions: [] });
  assert.equal(second.status, 201, JSON.stringify(second.body));

  const atLimit = await ctx.call('PATCH', `/groups/${groupId}/roles/${second.body.role.id}`, { name: 'r'.repeat(limit) });
  assert.equal(atLimit.status, 200, JSON.stringify(atLimit.body));

  const overLimit = await ctx.call('PATCH', `/groups/${groupId}/roles/${second.body.role.id}`, { name: 'r'.repeat(limit + 1) });
  assert.equal(overLimit.status, 400, JSON.stringify(overLimit.body));

  const duplicate = await ctx.call('PATCH', `/groups/${groupId}/roles/${second.body.role.id}`, { name: 'first' });
  assert.equal(duplicate.status, 409, JSON.stringify(duplicate.body));

  const stored = (await ctx.db.getGroupRoles(groupId)).find((role) => role.id === second.body.role.id);
  assert.equal(stored.name, 'r'.repeat(limit));
});

test('スペース更新でも説明の長さ上限が効く', async (t) => {
  const ctx = await setup();
  t.after(() => ctx.server.close());
  const limit = config.limits.callDescriptionLength;
  const space = await ctx.db.createSpace({
    ownerId: ctx.owner.id,
    name: 'stage',
    visibility: 'public',
    stage_settings: JSON.stringify({ version: 1, status: 'live', speaker_ids: [], allow_guest_join: false }),
  });

  const atLimit = await ctx.call('PATCH', `/spaces/${space.id}`, { description: 'b'.repeat(limit) });
  assert.equal(atLimit.status, 200, JSON.stringify(atLimit.body));
  assert.equal(atLimit.body.space.description.length, limit);

  const overLimit = await ctx.call('PATCH', `/spaces/${space.id}`, { description: 'b'.repeat(limit + 1) });
  assert.equal(overLimit.status, 400, JSON.stringify(overLimit.body));

  const stored = await ctx.db.getSpaceById(space.id);
  assert.equal((stored.description || '').length, limit);
});
