'use strict';

// 第85ラウンドC: 非公開グループは招待を受けた人だけが参加でき、
// メンバーと招待中の人以外へ詳細を返さない。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const groupsRouter = require('./groups');

async function startApp(t, db) {
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('/groups', groupsRouter);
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

async function createGroup(base, ownerHeaders, visibility) {
  const res = await fetch(`${base}/groups`, {
    method: 'POST',
    headers: ownerHeaders,
    body: JSON.stringify({ name: `g-${visibility}`, description: 'secret', visibility }),
  });
  assert.equal(res.status, 201);
  return (await res.json()).group;
}

test('非公開グループへ招待なしでは参加できず、詳細も返らない', async (t) => {
  const db = new InMemoryAdapter();
  const owner = await db.createUser({ name: 'owner' });
  const outsider = await db.createUser({ name: 'outsider' });
  const invited = await db.createUser({ name: 'invited' });
  const base = await startApp(t, db);
  const ownerHeaders = await headers(db, owner.id);
  const outsiderHeaders = await headers(db, outsider.id);
  const invitedHeaders = await headers(db, invited.id);
  const group = await createGroup(base, ownerHeaders, 'private');

  const join = await fetch(`${base}/groups/${group.id}/join`, {
    method: 'POST', headers: outsiderHeaders, body: '{}',
  });
  assert.equal(join.status, 404);
  const membership = await db.getGroupMembership(group.id, outsider.id);
  assert.notEqual(membership?.status, 'active');

  const detail = await fetch(`${base}/groups/${group.id}`, { headers: outsiderHeaders });
  assert.equal(detail.status, 404);
  const guestDetail = await fetch(`${base}/groups/${group.id}`);
  assert.equal(guestDetail.status, 404);
  const ownerDetail = await fetch(`${base}/groups/${group.id}`, { headers: ownerHeaders });
  assert.equal(ownerDetail.status, 200);

  // 招待中の人は詳細を見られるが、参加は招待の受諾でのみ成立する。
  const inviteRes = await fetch(`${base}/groups/${group.id}/invites`, {
    method: 'POST', headers: ownerHeaders, body: JSON.stringify({ user_id: invited.id }),
  });
  assert.equal(inviteRes.status, 201);
  const invite = (await inviteRes.json()).invite;
  const invitedDetail = await fetch(`${base}/groups/${group.id}`, { headers: invitedHeaders });
  assert.equal(invitedDetail.status, 200);
  const invitedJoin = await fetch(`${base}/groups/${group.id}/join`, {
    method: 'POST', headers: invitedHeaders, body: '{}',
  });
  assert.equal(invitedJoin.status, 403);
  const accept = await fetch(`${base}/groups/invites/${invite.id}/respond`, {
    method: 'POST', headers: invitedHeaders, body: JSON.stringify({ decision: 'accept' }),
  });
  assert.equal(accept.status, 200);
  assert.equal((await db.getGroupMembership(group.id, invited.id))?.status, 'active');

  // 禁止された人は、招待が残っていても詳細を見られず参加もできない。
  const banned = await db.createUser({ name: 'banned' });
  const bannedHeaders = await headers(db, banned.id);
  const bannedInviteRes = await fetch(`${base}/groups/${group.id}/invites`, {
    method: 'POST', headers: ownerHeaders, body: JSON.stringify({ user_id: banned.id }),
  });
  assert.equal(bannedInviteRes.status, 201);
  const bannedInvite = (await bannedInviteRes.json()).invite;
  const ban = await fetch(`${base}/groups/${group.id}/members/${banned.id}/ban`, {
    method: 'POST', headers: ownerHeaders, body: '{}',
  });
  assert.equal(ban.status, 200);
  const bannedDetail = await fetch(`${base}/groups/${group.id}`, { headers: bannedHeaders });
  assert.equal(bannedDetail.status, 404);
  const bannedAccept = await fetch(`${base}/groups/invites/${bannedInvite.id}/respond`, {
    method: 'POST', headers: bannedHeaders, body: JSON.stringify({ decision: 'accept' }),
  });
  assert.equal(bannedAccept.status, 404);
  assert.notEqual((await db.getGroupMembership(group.id, banned.id))?.status, 'active');
});

test('参加中のグループ詳細は参加情報と表示用ロール一覧をそれぞれ一度取得する', async (t) => {
  const db = new InMemoryAdapter();
  const owner = await db.createUser({ name: 'owner' });
  const viewer = await db.createUser({ name: 'viewer' });
  const base = await startApp(t, db);
  const group = await createGroup(base, await headers(db, owner.id), 'private');
  const viewerHeaders = await headers(db, viewer.id);
  const roles = await db.getGroupRoles(group.id);
  const memberRole = roles.find((role) => role.name === 'member');
  await db.createGroupRole({ id: 'owner-role', groupId: group.id, name: 'owner', isSystem: true });
  const joinedAt = '2026-01-01T00:00:00.000Z';
  await db.createGroupMembership({ groupId: group.id, userId: viewer.id, roleId: memberRole.id, status: 'active', joinedAt });

  const membership = t.mock.method(db, 'getGroupMembership');
  const roleList = t.mock.method(db, 'getGroupRoles');
  const individualRole = t.mock.method(db, 'getGroupRoleById');
  const res = await fetch(`${base}/groups/${group.id}`, { headers: viewerHeaders });
  assert.equal(res.status, 200);
  const detail = await res.json();
  assert.deepEqual(detail.group.membership, {
    group_id: group.id, user_id: viewer.id, role_id: memberRole.id, status: 'active', joined_at: joinedAt,
  });
  assert.deepEqual(detail.group.roles.map((role) => role.id), roles.map((role) => role.id));
  assert.equal(membership.mock.callCount(), 1);
  assert.equal(roleList.mock.callCount(), 1);
  assert.equal(individualRole.mock.callCount(), 0);
});

test('投稿一覧は非公開グループの存在を隠し、招待中や未参加の所有者にも参加を求める', async (t) => {
  const db = new InMemoryAdapter();
  const owner = await db.createUser({ name: 'owner' });
  const viewer = await db.createUser({ name: 'viewer' });
  const base = await startApp(t, db);
  const ownerHeaders = await headers(db, owner.id);
  const viewerHeaders = await headers(db, viewer.id);
  const group = await createGroup(base, ownerHeaders, 'private');
  const open = await createGroup(base, ownerHeaders, 'open');
  const membership = t.mock.method(db, 'getGroupMembership');
  const role = t.mock.method(db, 'getGroupRoleById');

  async function check(groupId, auth, status) {
    membership.mock.resetCalls();
    const res = await fetch(`${base}/groups/${groupId}/posts?author_id=invalid`, { headers: auth });
    assert.equal(res.status, status);
    assert.deepEqual(await res.json(), {
      error: status === 404 ? 'グループが見つかりません。' : 'このグループに参加している必要があります。',
    });
    assert.equal(membership.mock.callCount(), 1);
  }

  await check(open.id, viewerHeaders, 403);
  await check(group.id, viewerHeaders, 404);
  await db.createGroupInvite({ id: 'invite', groupId: group.id, inviterId: owner.id, inviteeId: viewer.id });
  await check(group.id, viewerHeaders, 403);
  await db.createGroupMembership({ groupId: group.id, userId: viewer.id, roleId: 'member', status: 'banned' });
  await check(group.id, viewerHeaders, 404);
  assert.equal(role.mock.callCount(), 0);
  await db.updateGroupMembership(group.id, owner.id, { status: 'pending' });
  await check(group.id, ownerHeaders, 403);
});

test('公開グループへの参加と招待制グループへの参加申請は従来どおり', async (t) => {
  const db = new InMemoryAdapter();
  const owner = await db.createUser({ name: 'owner' });
  const joiner = await db.createUser({ name: 'joiner' });
  const applicant = await db.createUser({ name: 'applicant' });
  const base = await startApp(t, db);
  const ownerHeaders = await headers(db, owner.id);

  const open = await createGroup(base, ownerHeaders, 'open');
  const join = await fetch(`${base}/groups/${open.id}/join`, {
    method: 'POST', headers: await headers(db, joiner.id), body: '{}',
  });
  assert.equal(join.status, 201);
  assert.equal((await db.getGroupMembership(open.id, joiner.id))?.status, 'active');

  const inviteOnly = await createGroup(base, ownerHeaders, 'invite');
  const request = await fetch(`${base}/groups/${inviteOnly.id}/join`, {
    method: 'POST', headers: await headers(db, applicant.id), body: '{}',
  });
  assert.equal(request.status, 202);
  assert.notEqual((await db.getGroupMembership(inviteOnly.id, applicant.id))?.status, 'active');
});
