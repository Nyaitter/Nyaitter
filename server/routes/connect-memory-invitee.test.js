'use strict';

// Connect の Memory はホストと参加済みメンバーだけが読める。更新通知も
// 同じ範囲に限られ、招待中（未参加）のユーザーへ本文が届かないことの
// 回帰テスト。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const connectRouter = require('./connect');

test('Memory 更新通知は招待中ユーザーへ届かない', async (t) => {
  const db = new InMemoryAdapter();
  const host = await db.createUser({ name: 'host' });
  const member = await db.createUser({ name: 'member' });
  const invitee = await db.createUser({ name: 'invitee' });
  const instance = await db.createConnectInstance({ hostId: host.id, name: 'inv', type: 'invite' });
  await db.createConnectParticipant({ instanceId: instance.id, userId: host.id, role: 'host' });
  await db.createConnectParticipant({ instanceId: instance.id, userId: member.id, role: 'member' });
  await db.createConnectParticipant({ instanceId: instance.id, userId: invitee.id, role: 'invited' });

  const sent = [];
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.locals.realtime = {
    sendToUsers(userIds, event) { sent.push({ userIds: [...userIds], event }); },
    sendToUser(userId, event) { sent.push({ userIds: [userId], event }); },
  };
  app.use('/connect', connectRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const session = await new SessionManager({ dbAdapter: db }).createSession(host.id, {});
  const headers = { authorization: `Bearer ${session.token}`, 'content-type': 'application/json' };

  const res = await fetch(`${base}/connect/instances/${instance.id}/memory`, {
    method: 'PUT', headers, body: JSON.stringify({ memory: 'secret-memory' }),
  });
  assert.equal(res.status, 200, await res.clone().text());
  // 通知は非同期に列挙されるため、届くまで待つ。
  for (let i = 0; i < 100 && sent.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].event.type, 'connect_memory_updated');
  assert.deepEqual(sent[0].userIds, [member.id]);
});

test('フォローを外した参加者へ Memory 更新通知は届かない', async (t) => {
  const db = new InMemoryAdapter();
  const host = await db.createUser({ name: 'host' });
  const staying = await db.createUser({ name: 'staying' });
  const leaver = await db.createUser({ name: 'leaver' });
  const instance = await db.createConnectInstance({ hostId: host.id, name: 'fol', type: 'follower' });
  await db.createConnectParticipant({ instanceId: instance.id, userId: host.id, role: 'host' });

  const sent = [];
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.locals.realtime = {
    sendToUsers(userIds, event) { sent.push({ userIds: [...userIds], event }); },
    sendToUser(userId, event) { sent.push({ userIds: [userId], event }); },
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

  for (const user of [staying, leaver]) {
    await db.toggleFollow(user.id, host.id);
    const res = await fetch(`${base}/connect/instances/${instance.id}/join`, {
      method: 'POST', headers: await headersFor(user.id),
    });
    assert.equal(res.status, 200, await res.clone().text());
  }
  // leaver だけフォローを外す。REST の Memory 取得は 403 になる状態。
  await db.toggleFollow(leaver.id, host.id);
  const leaverHeaders = await headersFor(leaver.id);
  const memoryRes = await fetch(`${base}/connect/instances/${instance.id}/memory`, {
    headers: leaverHeaders,
  });
  assert.equal(memoryRes.status, 403);

  const hostHeaders = await headersFor(host.id);
  const res = await fetch(`${base}/connect/instances/${instance.id}/memory`, {
    method: 'PUT', headers: hostHeaders, body: JSON.stringify({ memory: 'secret-memory' }),
  });
  assert.equal(res.status, 200, await res.clone().text());
  // 通知は非同期に列挙されるため、Memory 更新の通知が届くまで待つ。
  for (let i = 0; i < 100 && !sent.some((entry) => entry.event.type === 'connect_memory_updated'); i++) {
    await new Promise((r) => setTimeout(r, 5));
  }
  const memoryEvents = sent.filter((entry) => entry.event.type === 'connect_memory_updated');
  assert.equal(memoryEvents.length, 1);
  assert.deepEqual(memoryEvents[0].userIds, [staying.id]);
});
