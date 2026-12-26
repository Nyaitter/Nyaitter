'use strict';

// 第99ラウンドの回帰テスト。InMemory + 実ルーター。
// 120: 退出したホストの解散不可。121: 退出時のホスト譲渡。
// 123: 非オーナー管理者の管理者量産の禁止。125: 招待作成の 404/403 出し分け。
// 126: グループ公開スペースの旧オーナーの詳細取得。111: Origin なし Cookie 状態変更の拒否。
// 99: プッシュ引き継ぎの署名と検証エンドポイント。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const crypto = require('node:crypto');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const ConnectionManager = require('../services/realtime/ConnectionManager');
const config = require('../config');
const { csrfProtection } = require('../middleware/auth');
const { signPushHandoff, verifyPushHandoff } = require('../utils/pushHandoff');

config.dm.e2eEnabled = false;

const GROUP_ID = '123e4567-e89b-42d3-a456-426614174003';

async function listen(app) {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

async function call(base, method, path, token, body = undefined, extraHeaders = {}) {
  const headers = { ...extraHeaders };
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${base}${path}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
  let parsed = null;
  try { parsed = await res.json(); } catch (_) { parsed = null; }
  return { status: res.status, body: parsed };
}

async function makeUsers(db, names) {
  const users = {};
  for (const name of names) users[name] = await db.createUser({ name });
  const sm = new SessionManager({ dbAdapter: db });
  const tokens = {};
  for (const name of names) {
    const session = await sm.createSession(users[name].id, {});
    tokens[name] = session.token;
  }
  return { users, tokens };
}

function mount(db, ...routers) {
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.locals.realtime = new ConnectionManager();
  for (const [path, router] of routers) app.use(path, router);
  return app;
}

async function makeGroup(db, owner, admin, member, victim) {
  const group = await db.createGroup({ id: GROUP_ID, ownerId: owner.id, name: 'g', visibility: 'open' });
  const adminRole = await db.createGroupRole({
    id: crypto.randomUUID(), groupId: group.id, name: 'mod', permissions: ['admin'], isSystem: false, sortOrder: 10,
  });
  const memberRole = await db.createGroupRole({
    id: crypto.randomUUID(), groupId: group.id, name: 'member', permissions: ['post'], isSystem: false, sortOrder: 20,
  });
  await db.createGroupMembership({ groupId: group.id, userId: owner.id, status: 'active' });
  await db.createGroupMembership({ groupId: group.id, userId: admin.id, roleId: adminRole.id, status: 'active' });
  await db.createGroupMembership({ groupId: group.id, userId: member.id, roleId: memberRole.id, status: 'active' });
  await db.createGroupMembership({ groupId: group.id, userId: victim.id, roleId: memberRole.id, status: 'active' });
  return { group, adminRole, memberRole };
}

test('120: 退出したホストは解散できず、残りのメンバーの会話は残る', async (t) => {
  const db = new InMemoryAdapter();
  const { users, tokens } = await makeUsers(db, ['host', 'a', 'b']);
  const dm = await db.createGroupDm({ hostId: users.host.id, member: [users.host.id, users.a.id, users.b.id], title: 'g' });
  const { server, base } = await listen(mount(db, ['/dm', require('./dm')]));
  t.after(() => server.close());
  assert.equal((await call(base, 'POST', `/dm/${dm.id}/leave`, tokens.host, {})).status, 200);
  assert.equal((await call(base, 'DELETE', `/dm/${dm.id}`, tokens.host)).status, 404);
  assert.equal((await call(base, 'GET', `/dm/${dm.id}`, tokens.a)).status, 200);
  const after = await db.getGroupDm(dm.id);
  assert.equal(after.host_id, users.a.id);
});

test('121: ホストの退出で先頭の承認済みメンバーへ譲り、承認済みが誰もいなければ会話が消える', async (t) => {
  const db = new InMemoryAdapter();
  const { users, tokens } = await makeUsers(db, ['host', 'a', 'b', 'pending']);
  const dm = await db.createGroupDm({ hostId: users.host.id, member: [users.host.id, users.a.id, users.b.id], title: 'g' });
  const dm2 = await db.createGroupDm({ hostId: users.host.id, member: [users.host.id, users.pending.id], title: 'p' });
  await db.updateGroupDm(dm2.id, { accepted: [users.host.id] });
  const dm3 = await db.createGroupDm({ hostId: users.host.id, member: [users.host.id, users.a.id], title: '1-1' });
  const { server, base } = await listen(mount(db, ['/dm', require('./dm')]));
  t.after(() => server.close());
  assert.equal((await call(base, 'POST', `/dm/${dm.id}/leave`, tokens.host, {})).status, 200);
  assert.equal((await db.getGroupDm(dm.id)).host_id, users.a.id);
  assert.equal((await call(base, 'PUT', `/dm/${dm.id}`, tokens.a, { title: 'renamed' })).status, 200);
  assert.equal((await call(base, 'POST', `/dm/${dm2.id}/leave`, tokens.host, {})).status, 200);
  assert.equal(await db.getGroupDm(dm2.id), null);
  assert.equal((await call(base, 'POST', `/dm/${dm3.id}/leave`, tokens.host, {})).status, 200);
  const oneToOne = await db.getGroupDm(dm3.id);
  assert.equal(oneToOne.host_id, users.a.id);
  assert.deepEqual(oneToOne.member, [users.a.id]);
});

test('123: 非オーナー管理者は admin 付きロールの作成・付け足し・割当ができない', async (t) => {
  const db = new InMemoryAdapter();
  const { users, tokens } = await makeUsers(db, ['owner', 'admin', 'member', 'victim']);
  const { adminRole, memberRole } = await makeGroup(db, users.owner, users.admin, users.member, users.victim);
  const { server, base } = await listen(mount(db, ['/groups', require('./groups')]));
  t.after(() => server.close());
  assert.equal((await call(base, 'POST', `/groups/${GROUP_ID}/roles`, tokens.admin, { name: 'sub-admin', permissions: ['admin', 'post'] })).status, 403);
  assert.equal((await call(base, 'POST', `/groups/${GROUP_ID}/roles`, tokens.owner, { name: 'sub-admin', permissions: ['admin', 'post'] })).status, 201);
  assert.equal((await call(base, 'PATCH', `/groups/${GROUP_ID}/roles/${memberRole.id}`, tokens.admin, { permissions: ['post', 'admin'] })).status, 403);
  assert.equal((await call(base, 'PATCH', `/groups/${GROUP_ID}/members/${users.member.id}`, tokens.admin, { role_id: adminRole.id })).status, 403);
  assert.equal((await call(base, 'PATCH', `/groups/${GROUP_ID}/roles/${adminRole.id}`, tokens.admin, { permissions: ['post'] })).status, 403);
  assert.equal((await call(base, 'PATCH', `/groups/${GROUP_ID}/members/${users.member.id}`, tokens.owner, { role_id: adminRole.id })).status, 200);
});

test('125: 招待作成は非メンバーに存在の有無で応答を変えない', async (t) => {
  const db = new InMemoryAdapter();
  const { users, tokens } = await makeUsers(db, ['owner', 'outsider']);
  await db.createGroup({ id: GROUP_ID, ownerId: users.owner.id, name: 'g', visibility: 'open' });
  await db.createGroupMembership({ groupId: GROUP_ID, userId: users.owner.id, status: 'active' });
  const { server, base } = await listen(mount(db, ['/groups', require('./groups')]));
  t.after(() => server.close());
  assert.equal((await call(base, 'POST', `/groups/${GROUP_ID}/invites`, tokens.outsider, { user_id: users.owner.id })).status, 403);
  assert.equal((await call(base, 'POST', `/groups/${GROUP_ID}/invites`, tokens.outsider, { user_id: 999999 })).status, 403);
  assert.equal((await call(base, 'POST', `/groups/${GROUP_ID}/invites`, tokens.owner, { user_id: users.outsider.id })).status, 201);
  assert.equal((await call(base, 'POST', `/groups/${GROUP_ID}/invites`, tokens.owner, { user_id: users.outsider.id })).status, 409);
  assert.equal((await call(base, 'POST', `/groups/${GROUP_ID}/invites`, tokens.owner, { user_id: users.owner.id })).status, 400);
});

test('126: グループを抜けたスペースのオーナーは詳細を再び開ける', async (t) => {
  const db = new InMemoryAdapter();
  const { users, tokens } = await makeUsers(db, ['owner', 'newowner', 'other']);
  const group = await db.createGroup({ id: GROUP_ID, ownerId: users.owner.id, name: 'g', visibility: 'open' });
  await db.createGroupRole({
    id: crypto.randomUUID(), groupId: group.id, name: 'admin', permissions: ['admin'], isSystem: true, sortOrder: 1,
  });
  const memberRole = await db.createGroupRole({
    id: crypto.randomUUID(), groupId: group.id, name: 'member', permissions: ['post'], isSystem: true, sortOrder: 2,
  });
  await db.createGroupRole({
    id: crypto.randomUUID(), groupId: group.id, name: 'owner', permissions: ['admin'], isSystem: true, sortOrder: 0,
  });
  await db.createGroupMembership({ groupId: group.id, userId: users.owner.id, status: 'active' });
  await db.createGroupMembership({ groupId: group.id, userId: users.newowner.id, roleId: memberRole.id, status: 'active' });
  await db.createGroupMembership({ groupId: group.id, userId: users.other.id, roleId: memberRole.id, status: 'active' });
  const space = await db.createSpace({
    ownerId: users.owner.id, name: 'stage', visibility: 'group', groupId: group.id,
    stage_settings: JSON.stringify({ version: 1, status: 'live', speaker_ids: [], allow_guest_join: false }),
  });
  const { server, base } = await listen(mount(db,
    ['/groups', require('./groups')],
    ['/spaces', require('./spaces')]));
  t.after(() => server.close());
  assert.equal((await call(base, 'POST', `/groups/${GROUP_ID}/transfer-owner`, tokens.owner, { user_id: users.newowner.id })).status, 200);
  assert.equal((await call(base, 'POST', `/groups/${GROUP_ID}/leave`, tokens.owner, {})).status, 200);
  assert.equal((await call(base, 'GET', `/spaces/${space.id}`, tokens.owner)).status, 200);
  assert.equal((await call(base, 'GET', `/spaces/${space.id}`, tokens.newowner)).status, 200);
});

test('111: Cookie 付き状態変更は Origin が無ければ 403 になる', async () => {
  const csrfResult = (headers) => new Promise((resolve) => {
    const req = {
      method: 'POST',
      protocol: 'https',
      headers,
      get: (name) => (name.toLowerCase() === 'host' ? 'example.test' : headers[name.toLowerCase()]),
    };
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json() { resolve(this.statusCode); return this; },
    };
    csrfProtection(req, res, () => resolve(200));
  });
  assert.equal(await csrfResult({ cookie: 'nyaitter_session=x' }), 403);
  assert.equal(await csrfResult({ cookie: 'nyaitter_session=x', 'sec-fetch-site': 'none' }), 403);
  assert.equal(await csrfResult({ cookie: 'nyaitter_session=x', origin: 'https://example.test' }), 200);
  assert.equal(await csrfResult({ cookie: 'nyaitter_session=x', origin: 'https://evil.example' }), 403);
  assert.equal(await csrfResult({ origin: 'https://evil.example' }), 200);
});

test('99: プッシュ引き継ぎは署名付きで検証でき、改ざん・期限切れ・他人は通らない', async (t) => {
  const fields = { userId: 10, notificationId: 777, dmId: '42', type: 'dm_call' };
  const signed = signPushHandoff(fields);
  assert.ok(signed);
  assert.equal(typeof signed.signature, 'string');
  assert.ok(Number.isInteger(signed.exp));
  const verified = verifyPushHandoff({ ...fields, exp: signed.exp, signature: signed.signature });
  assert.equal(verified.dmId, '42');
  assert.equal(verified.type, 'dm_call');
  assert.equal(verifyPushHandoff({ ...fields, userId: 11, exp: signed.exp, signature: signed.signature }), null);
  assert.equal(verifyPushHandoff({ ...fields, exp: signed.exp, signature: `${signed.signature.slice(0, -2)}aa` }), null);
  const expired = signPushHandoff(fields, -1000);
  assert.equal(verifyPushHandoff({ ...fields, exp: expired.exp, signature: expired.signature }), null);
  assert.equal(verifyPushHandoff({ ...fields, exp: signed.exp, signature: 'garbage' }), null);

  const db = new InMemoryAdapter();
  const { users, tokens } = await makeUsers(db, ['u', 'v']);
  const { server, base } = await listen(mount(db, ['/push', require('./push')]));
  t.after(() => server.close());
  const good = signPushHandoff({ userId: users.u.id, notificationId: 777, dmId: '42', type: 'dm_call' });
  const body = (signature, exp = good.exp) => ({
    user_id: users.u.id, notification_id: 777, type: 'dm_call', target_id: '42', exp, signature,
  });
  const post = (token, payload, extraHeaders = {}) => call(base, 'POST', '/push/handoff/verify', token, payload, { origin: base, ...extraHeaders });
  const res = await post(tokens.u, body(good.signature));
  assert.equal(res.status, 200);
  assert.equal(res.body.valid, true);
  assert.equal((await post(tokens.v, body(good.signature))).status, 403);
  assert.equal((await post(tokens.u, body(`${good.signature.slice(0, -2)}aa`))).status, 403);
  const expiredBody = signPushHandoff({ userId: users.u.id, notificationId: 777, dmId: '42', type: 'dm_call' }, -1000);
  assert.equal((await post(tokens.u, body(expiredBody.signature, expiredBody.exp))).status, 403);
  const others = signPushHandoff({ userId: users.v.id, notificationId: 777, dmId: '42', type: 'dm_call' });
  assert.equal((await post(tokens.u, {
    user_id: users.v.id, notification_id: 777, type: 'dm_call', target_id: '42', exp: others.exp, signature: others.signature,
  })).status, 403);
  assert.equal((await call(base, 'POST', '/push/handoff/verify', tokens.u, body(good.signature))).status, 403);
});
