'use strict';

// Connect のホスト退出と凍結アカウントの参加の回帰テスト。
// 173: ホスト退出時は残存メンバー最先頭へホストが移り、残存がなければインスタンスが消える。
// 60: 凍結中のアカウントは REST の join で参加記録を作れない。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const connectRouter = require('./connect');

async function setup(t) {
  const db = new InMemoryAdapter();
  const host = await db.createUser({ name: 'host' });
  const member = await db.createUser({ name: 'member' });
  const frozen = await db.createUser({ name: 'frozen' });
  const instance = await db.createConnectInstance({ hostId: host.id, name: 'room', type: 'public' });
  await db.createConnectParticipant({ instanceId: instance.id, userId: host.id, role: 'host' });
  await db.createConnectParticipant({ instanceId: instance.id, userId: member.id, role: 'member' });

  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.locals.realtime = {
    sendToUsers() {},
    sendToUser() {},
  };
  app.use('/connect', connectRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const sessions = new SessionManager({ dbAdapter: db });
  const headersFor = async (userId) => {
    const session = await sessions.createSession(userId, {});
    return { authorization: `Bearer ${session.token}`, 'content-type': 'application/json' };
  };
  return { db, host, member, frozen, instance, base, headersFor };
}

test('ホスト退出時は残存メンバー最先頭へホストが移る', async (t) => {
  const { db, host, member, instance, base, headersFor } = await setup(t);
  const hostHeaders = await headersFor(host.id);
  const memberHeaders = await headersFor(member.id);

  // 退出前はホストが改名できることの対照。
  const before = await fetch(`${base}/connect/instances/${instance.id}`, {
    method: 'PATCH', headers: hostHeaders, body: JSON.stringify({ name: 'before' }),
  });
  assert.equal(before.status, 200, await before.clone().text());

  const leave = await fetch(`${base}/connect/instances/${instance.id}/leave`, {
    method: 'POST', headers: hostHeaders,
  });
  assert.equal(leave.status, 200, await leave.clone().text());
  assert.equal((await leave.json()).removed, true);
  assert.equal(await db.getConnectParticipant(instance.id, host.id), null);

  const stored = await db.getConnectInstanceById(instance.id);
  assert.ok(stored);
  assert.equal(Number(stored.hostId ?? stored.host_id), Number(member.id));
  const memberParticipant = await db.getConnectParticipant(instance.id, member.id);
  assert.equal(memberParticipant.role, 'host');

  // 移譲を受けたメンバーはホスト操作ができる。
  const rename = await fetch(`${base}/connect/instances/${instance.id}`, {
    method: 'PATCH', headers: memberHeaders, body: JSON.stringify({ name: 'after' }),
  });
  assert.equal(rename.status, 200, await rename.clone().text());
  assert.equal((await db.getConnectInstanceById(instance.id)).name, 'after');

  // 退出した旧ホストはホスト操作ができない。
  const oldHostRename = await fetch(`${base}/connect/instances/${instance.id}`, {
    method: 'PATCH', headers: hostHeaders, body: JSON.stringify({ name: 'old-host' }),
  });
  assert.equal(oldHostRename.status, 403);
});

test('ホスト退出時に残存メンバーがいなければインスタンスが消える', async (t) => {
  const { db, host, base, headersFor } = await setup(t);
  const solo = await db.createConnectInstance({ hostId: host.id, name: 'solo', type: 'public' });
  await db.createConnectParticipant({ instanceId: solo.id, userId: host.id, role: 'host' });
  const hostHeaders = await headersFor(host.id);

  const leave = await fetch(`${base}/connect/instances/${solo.id}/leave`, {
    method: 'POST', headers: hostHeaders,
  });
  assert.equal(leave.status, 200, await leave.clone().text());
  assert.equal((await leave.json()).removed, true);
  assert.equal(await db.getConnectInstanceById(solo.id), null);
});

test('凍結中のアカウントは join で参加記録を作れない', async (t) => {
  const { db, frozen, instance, base, headersFor } = await setup(t);
  db.users.get(Number(frozen.id)).freeze = '2030-01-01T00:00:00.000Z';
  const frozenHeaders = await headersFor(frozen.id);

  const denied = await fetch(`${base}/connect/instances/${instance.id}/join`, {
    method: 'POST', headers: frozenHeaders,
  });
  assert.equal(denied.status, 403, await denied.clone().text());
  assert.equal(await db.getConnectParticipant(instance.id, frozen.id), null);

  db.users.get(Number(frozen.id)).freeze = null;
  const allowed = await fetch(`${base}/connect/instances/${instance.id}/join`, {
    method: 'POST', headers: frozenHeaders,
  });
  assert.equal(allowed.status, 200, await allowed.clone().text());
  assert.ok(await db.getConnectParticipant(instance.id, frozen.id));
});

test('凍結中のアカウントは参加済みでも join の再送が通らない', async (t) => {
  const { db, member, instance, base, headersFor } = await setup(t);
  const memberHeaders = await headersFor(member.id);
  db.users.get(Number(member.id)).freeze = '2030-01-01T00:00:00.000Z';

  // 凍結中は認証層で止まるため、参加済みの行があっても再送は 403 になる。
  const again = await fetch(`${base}/connect/instances/${instance.id}/join`, {
    method: 'POST', headers: memberHeaders,
  });
  assert.equal(again.status, 403, await again.clone().text());
  assert.ok(await db.getConnectParticipant(instance.id, member.id));
});
