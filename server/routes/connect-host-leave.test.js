'use strict';

// Connect のホスト退出と凍結アカウントの参加の回帰テスト。
// 54: 退出したホストは hostId が残っていても PATCH・削除ができない。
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

test('退出したホストはインスタンスの変更と削除ができない', async (t) => {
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

  const rename = await fetch(`${base}/connect/instances/${instance.id}`, {
    method: 'PATCH', headers: hostHeaders, body: JSON.stringify({ name: 'after' }),
  });
  assert.equal(rename.status, 403, await rename.clone().text());
  const stored = await db.getConnectInstanceById(instance.id);
  assert.equal(stored.name, 'before');

  const remove = await fetch(`${base}/connect/instances/${instance.id}`, {
    method: 'DELETE', headers: hostHeaders,
  });
  assert.equal(remove.status, 403, await remove.clone().text());
  assert.ok(await db.getConnectInstanceById(instance.id));

  // 参加中のメンバーもホスト操作はできないことの対照。
  const memberRename = await fetch(`${base}/connect/instances/${instance.id}`, {
    method: 'PATCH', headers: memberHeaders, body: JSON.stringify({ name: 'member' }),
  });
  assert.equal(memberRename.status, 403);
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
