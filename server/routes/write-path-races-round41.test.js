'use strict';

// 第41ラウンド: チェック後に状態が変わる競合（TOCTOU）の回帰テスト。
// - 認証プロバイダーの初回ログイン（find-or-create）の同時実行でアカウントが重複しないこと
// - グループ参加の上限・参加申請・招待・ロール作成の同時実行で重複や上限超過が起きないこと
// - Connect インスタンス作成とステージ作成の上限を同時実行で超えないこと
// - Hub 絵文字セットの同一ID作成が 409 になり、いいねの同時切り替えで片方が消えないこと
// - HandleID の同時設定で重複しないこと、インポスター作成の上限を超えないこと
// アダプタ境界に setImmediate の遅延を挟み、実DBのような非同期の間隔で同時実行を再現する。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const BaseAuthProvider = require('../services/auth/providers/BaseAuthProvider');
const NyaitterAuthProvider = require('../services/auth/providers/NyaitterAuthProvider');
const { createGroupWithDefaultRoles } = require('../services/GroupService');
const hubService = require('../services/HubService');
const config = require('../config');
const groupsRouter = require('./groups');
const connectRouter = require('./connect');
const callsRouter = require('./calls');
const hubRouter = require('./hub');
const usersRouter = require('./users');
const impostersRouter = require('./imposters');

const tick = () => new Promise((resolve) => setImmediate(resolve));

function delayMethods(db, names) {
  for (const name of names) {
    if (typeof db[name] !== 'function') continue;
    const orig = db[name].bind(db);
    db[name] = async (...args) => { await tick(); const r = await orig(...args); await tick(); return r; };
  }
}

async function startApp(db, mounts) {
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  for (const [path, router] of mounts) app.use(path, router);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

async function makeUser(db, sm, name) {
  const user = await db.createUser({ scid: `r41_${name}`, name, auth_provider: 'scratch' });
  const session = await sm.createSession(user.id, {});
  return { user, token: session.token };
}

function post(base, path, token, body) {
  return fetch(`${base}${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
}

test('認証プロバイダーの初回ログインを同時に投げてもアカウントは1つだけできる', async () => {
  const db = new InMemoryAdapter();
  delayMethods(db, ['findUserByAuthProvider', 'getUserByScid', 'createUser', 'linkAuthProvider']);
  class TestProvider extends BaseAuthProvider {
    get name() { return 'testprov'; }
  }
  const provider = new TestProvider();
  const authResult = {
    success: true,
    identity: { authProvider: 'testprov', externalId: 'ext-41', name: 'Ignored' },
    profile: {},
  };
  const context = { config: {}, payload: { name: 'First User' }, req: null };
  const resolved = await Promise.all([
    provider.resolveUser(db, authResult, context),
    provider.resolveUser(db, authResult, context),
    provider.resolveUser(db, authResult, context),
    provider.resolveUser(db, authResult, context),
  ]);
  assert.equal(new Set(resolved.map((u) => u.id)).size, 1);
  assert.equal([...db.users.keys()].filter(id => id > 0).length, 1);
  assert.equal((await db.getUserById(-1)).auth_provider, "system");
});

test('Nyaitter認証の初回ログインを同時に投げてもアカウントは1つだけできる', async () => {
  const db = new InMemoryAdapter();
  delayMethods(db, ['findUserByAuthProvider', 'createUser', 'linkAuthProvider']);
  const provider = new NyaitterAuthProvider();
  const authResult = {
    success: true,
    identity: {
      authProvider: 'nyaitter',
      externalId: 'remote.example:41',
      name: 'Remote User',
      scid: null,
      providerDomain: 'remote.example',
    },
    profile: { name: 'Remote User' },
  };
  const context = { config: {}, req: null };
  const resolved = await Promise.all([
    provider.resolveUser(db, authResult, context),
    provider.resolveUser(db, authResult, context),
    provider.resolveUser(db, authResult, context),
  ]);
  assert.equal(new Set(resolved.map((u) => u.id)).size, 1);
  assert.equal([...db.users.keys()].filter(id => id > 0).length, 1);
  assert.equal((await db.getUserById(-1)).auth_provider, "system");
});

test('グループへの同時参加でも参加者数の上限を超えない', async (t) => {
  const previous = config.limits.groupMaxMembersPerGroup;
  config.limits.groupMaxMembersPerGroup = 2;
  t.after(() => { config.limits.groupMaxMembersPerGroup = previous; });
  const db = new InMemoryAdapter();
  delayMethods(db, ['getGroupById', 'getGroupMembership', 'getGroupRoles', 'getUserGroups', 'createGroupMembership']);
  const sm = new SessionManager({ dbAdapter: db });
  const owner = await makeUser(db, sm, 'grp_owner');
  const group = await createGroupWithDefaultRoles(db, { ownerId: owner.user.id, name: 'cap group', visibility: 'open' });
  const joiners = [];
  for (let i = 0; i < 4; i++) joiners.push(await makeUser(db, sm, `grp_j${i}`));
  const { server, base } = await startApp(db, [['/groups', groupsRouter]]);
  try {
    const results = await Promise.all(joiners.map((j) => post(base, `/groups/${group.id}/join`, j.token)));
    assert.equal(results.filter((r) => r.status === 201).length, 1, JSON.stringify(results));
    assert.equal(results.filter((r) => r.status === 409).length, 3, JSON.stringify(results));
    const memberships = await db.getGroupMemberships(group.id, { status: 'active', limit: 100 });
    assert.equal(memberships.length, 2);
  } finally {
    server.close();
  }
});

test('招待制グループへの同時申請で保留中の申請は1件だけできる', async () => {
  const db = new InMemoryAdapter();
  delayMethods(db, ['getGroupById', 'getGroupMembership', 'getGroupJoinRequests', 'createGroupJoinRequest', 'getGroupMemberIdsWithPermission']);
  const sm = new SessionManager({ dbAdapter: db });
  const owner = await makeUser(db, sm, 'req_owner');
  const group = await createGroupWithDefaultRoles(db, { ownerId: owner.user.id, name: 'invite group', visibility: 'invite' });
  const applicant = await makeUser(db, sm, 'req_applicant');
  const { server, base } = await startApp(db, [['/groups', groupsRouter]]);
  try {
    const results = await Promise.all([
      post(base, `/groups/${group.id}/join`, applicant.token),
      post(base, `/groups/${group.id}/join`, applicant.token),
      post(base, `/groups/${group.id}/join`, applicant.token),
    ]);
    assert.equal(results.filter((r) => r.status === 202).length, 1, JSON.stringify(results));
    assert.equal(results.filter((r) => r.status === 409).length, 2, JSON.stringify(results));
    const requests = await db.getGroupJoinRequests({ groupId: group.id, userId: applicant.user.id, status: 'pending', limit: 10 });
    assert.equal(requests.length, 1);
  } finally {
    server.close();
  }
});

test('同じ相手への同時招待で保留中の招待は1件だけできる', async () => {
  const db = new InMemoryAdapter();
  delayMethods(db, ['getGroupById', 'getGroupMembership', 'getGroupInvites', 'createGroupInvite', 'getUserById']);
  const sm = new SessionManager({ dbAdapter: db });
  const owner = await makeUser(db, sm, 'inv_owner');
  const group = await createGroupWithDefaultRoles(db, { ownerId: owner.user.id, name: 'invite src', visibility: 'open' });
  const invitee = await makeUser(db, sm, 'inv_invitee');
  const { server, base } = await startApp(db, [['/groups', groupsRouter]]);
  try {
    const results = await Promise.all([
      post(base, `/groups/${group.id}/invites`, owner.token, { user_id: invitee.user.id }),
      post(base, `/groups/${group.id}/invites`, owner.token, { user_id: invitee.user.id }),
      post(base, `/groups/${group.id}/invites`, owner.token, { user_id: invitee.user.id }),
    ]);
    assert.equal(results.filter((r) => r.status === 201).length, 1, JSON.stringify(results));
    assert.equal(results.filter((r) => r.status === 409).length, 2, JSON.stringify(results));
    const invites = await db.getGroupInvites({ groupId: group.id, inviteeId: invitee.user.id, status: 'pending', limit: 10 });
    assert.equal(invites.length, 1);
  } finally {
    server.close();
  }
});

test('同名ロールの同時作成でロールは1つだけできる', async () => {
  const db = new InMemoryAdapter();
  delayMethods(db, ['getGroupById', 'getGroupMembership', 'getGroupRoles', 'createGroupRole']);
  const sm = new SessionManager({ dbAdapter: db });
  const owner = await makeUser(db, sm, 'role_owner');
  const group = await createGroupWithDefaultRoles(db, { ownerId: owner.user.id, name: 'role group', visibility: 'open' });
  const { server, base } = await startApp(db, [['/groups', groupsRouter]]);
  try {
    const results = await Promise.all([
      post(base, `/groups/${group.id}/roles`, owner.token, { name: 'Moderator', permissions: [] }),
      post(base, `/groups/${group.id}/roles`, owner.token, { name: 'Moderator', permissions: [] }),
      post(base, `/groups/${group.id}/roles`, owner.token, { name: 'Moderator', permissions: [] }),
    ]);
    assert.equal(results.filter((r) => r.status === 201).length, 1, JSON.stringify(results));
    assert.equal(results.filter((r) => r.status === 409).length, 2, JSON.stringify(results));
    const roles = await db.getGroupRoles(group.id);
    assert.equal(roles.filter((r) => r.name === 'Moderator').length, 1);
  } finally {
    server.close();
  }
});

test('Connectインスタンスの同時作成でもホストごとの上限を超えない', async (t) => {
  const previous = config.limits.connectMaxInstancesPerHost;
  config.limits.connectMaxInstancesPerHost = 1;
  t.after(() => { config.limits.connectMaxInstancesPerHost = previous; });
  const db = new InMemoryAdapter();
  delayMethods(db, ['countConnectInstancesByHost', 'createConnectInstance', 'createConnectParticipant']);
  const sm = new SessionManager({ dbAdapter: db });
  const host = await makeUser(db, sm, 'conn_host');
  const { server, base } = await startApp(db, [['/connect', connectRouter]]);
  try {
    const results = await Promise.all([
      post(base, '/connect/instances', host.token, { name: 'one', type: 'public' }),
      post(base, '/connect/instances', host.token, { name: 'two', type: 'public' }),
      post(base, '/connect/instances', host.token, { name: 'three', type: 'public' }),
    ]);
    assert.equal(results.filter((r) => r.status === 201).length, 1, JSON.stringify(results));
    assert.equal(results.filter((r) => r.status === 409).length, 2, JSON.stringify(results));
    assert.equal(await db.countConnectInstancesByHost(host.user.id), 1);
  } finally {
    server.close();
  }
});

test('ステージの同時作成でも作成数の上限を超えない', async (t) => {
  const previous = config.limits.spaceMaxCreatedPerUser;
  config.limits.spaceMaxCreatedPerUser = 1;
  t.after(() => { config.limits.spaceMaxCreatedPerUser = previous; });
  const db = new InMemoryAdapter();
  delayMethods(db, ['countNonEndedStagesByOwner', 'createSpace', 'createSpaceChannel', 'createSpaceMember']);
  const sm = new SessionManager({ dbAdapter: db });
  const host = await makeUser(db, sm, 'stage_host');
  const { server, base } = await startApp(db, [['/calls', callsRouter]]);
  try {
    const results = await Promise.all([
      post(base, '/calls/stages', host.token, { name: 'stage one' }),
      post(base, '/calls/stages', host.token, { name: 'stage two' }),
      post(base, '/calls/stages', host.token, { name: 'stage three' }),
    ]);
    assert.equal(results.filter((r) => r.status === 201).length, 1, JSON.stringify(results));
    assert.equal(results.filter((r) => r.status === 403).length, 2, JSON.stringify(results));
    assert.equal(await db.countNonEndedStagesByOwner(host.user.id), 1);
  } finally {
    server.close();
  }
});

test('Hub絵文字セットの同一ID同時作成は1件だけ成功し他は409になる', async () => {
  const db = new InMemoryAdapter();
  delayMethods(db, ['getHubEmojiSet', 'createHubEmojiSet', 'getUserById']);
  const sm = new SessionManager({ dbAdapter: db });
  const a = await makeUser(db, sm, 'hub_a');
  const b = await makeUser(db, sm, 'hub_b');
  const { server, base } = await startApp(db, [['/hub', hubRouter]]);
  try {
    const payload = (u) => ({
      id: 'race-set',
      name: 'Race Set',
      emojis: [{ id: 'smile', key: `attachments/${u.user.id}/smile.png`, format: 'png' }],
    });
    const results = await Promise.all([
      post(base, '/hub/emoji-sets', a.token, payload(a)),
      post(base, '/hub/emoji-sets', b.token, payload(b)),
    ]);
    assert.deepEqual(results.map((r) => r.status).sort(), [201, 409], JSON.stringify(results));
    const stored = await db.getHubEmojiSet('race-set');
    assert.ok(stored);
  } finally {
    server.close();
  }
});

test('Hub絵文字セットへの同時いいねで両方のいいねが残る', async () => {
  const db = new InMemoryAdapter();
  await db.createHubEmojiSet({
    id: 'like-set', name: 'Like Set', summary: '', ownerId: 1, ownerName: 'owner',
    creditSuffix: '', createdAt: Date.now(), likedBy: [], emojis: [],
  });
  delayMethods(db, ['getHubEmojiSet', 'updateHubEmojiSet']);
  const [first, second] = await Promise.all([
    hubService.toggleEmojiSetLike(db, 'like-set', 101),
    hubService.toggleEmojiSetLike(db, 'like-set', 202),
  ]);
  assert.ok(first && second);
  const stored = await db.getHubEmojiSet('like-set');
  assert.deepEqual([...stored.likedBy].sort((x, y) => x - y), [101, 202]);
});

test('HandleIDの同時設定で同じHandleIDは1人にだけ付く', async () => {
  const db = new InMemoryAdapter();
  delayMethods(db, ['getUserByHandleId', 'updateUserProfile', 'getUserById', 'getReputationProfile']);
  const sm = new SessionManager({ dbAdapter: db });
  const a = await makeUser(db, sm, 'handle_a');
  const b = await makeUser(db, sm, 'handle_b');
  const { server, base } = await startApp(db, [['/users', usersRouter]]);
  try {
    const put = (token) => fetch(`${base}/users/me`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ handle_id: 'racehandle' }),
    }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
    const results = await Promise.all([put(a.token), put(b.token)]);
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 400], JSON.stringify(results));
    const holder = await db.getUserByHandleId('racehandle');
    assert.ok(holder);
    const other = holder.id === a.user.id ? b.user : a.user;
    const otherNow = await db.getUserById(other.id);
    assert.notEqual(otherNow.handle_id, 'racehandle');
  } finally {
    server.close();
  }
});

test('インポスターの同時作成でも作成数の上限を超えない', async (t) => {
  const previous = config.limits.impostersPerParent;
  config.limits.impostersPerParent = 1;
  t.after(() => { config.limits.impostersPerParent = previous; });
  const db = new InMemoryAdapter();
  delayMethods(db, ['getImpostersByParentId', 'createUser', 'getUserById']);
  const sm = new SessionManager({ dbAdapter: db });
  const parent = await makeUser(db, sm, 'imp_parent');
  const { server, base } = await startApp(db, [['/imposters', impostersRouter]]);
  try {
    const results = await Promise.all([
      post(base, '/imposters', parent.token, { name: 'imp one' }),
      post(base, '/imposters', parent.token, { name: 'imp two' }),
      post(base, '/imposters', parent.token, { name: 'imp three' }),
    ]);
    assert.equal(results.filter((r) => r.status === 201).length, 1, JSON.stringify(results));
    assert.equal(results.filter((r) => r.status === 409).length, 2, JSON.stringify(results));
  } finally {
    server.close();
  }
});
