'use strict';

// Connect の Memory 書き込みと追放が重なったとき、追放後に書き込みが
// 通らないことの回帰テスト。書き込みは参加確認から保存まで直列化する。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const connectRouter = require('./connect');

test('Memory 書き込みと追放が重なっても、追放後に書き込みは通らない', async (t) => {
  const db = new InMemoryAdapter();
  const host = await db.createUser({ name: 'host' });
  const member = await db.createUser({ name: 'member' });
  const instance = await db.createConnectInstance({ hostId: host.id, name: 'race', type: 'public' });
  await db.createConnectParticipant({ instanceId: instance.id, userId: host.id, role: 'host' });
  await db.createConnectParticipant({ instanceId: instance.id, userId: member.id, role: 'member' });

  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.locals.realtime = {
    sendToUsers() {},
    sendToUser() {},
    leaveConnect() {},
  };
  app.use('/connect', connectRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const sessions = new SessionManager({ dbAdapter: db });
  const memberHeaders = {
    authorization: `Bearer ${(await sessions.createSession(member.id, {})).token}`,
    'content-type': 'application/json',
  };
  const hostHeaders = {
    authorization: `Bearer ${(await sessions.createSession(host.id, {})).token}`,
    'content-type': 'application/json',
  };

  // 書き込みの保存で止め、追放が重なる状況を作る。
  let releasePut;
  const putStalled = new Promise((resolve) => { releasePut = resolve; });
  const originalUpdate = db.updateConnectInstance.bind(db);
  let stalled = false;
  db.updateConnectInstance = async (...args) => {
    if (!stalled) {
      stalled = true;
      await putStalled;
    }
    return originalUpdate(...args);
  };

  const putPromise = fetch(`${base}/connect/instances/${instance.id}/memory`, {
    method: 'PUT', headers: memberHeaders, body: JSON.stringify({ memory: 'member-write' }),
  });
  for (let i = 0; i < 100 && !stalled; i += 1) await new Promise((r) => setTimeout(r, 10));
  assert.ok(stalled, 'PUT が保存で止まる');

  // 書き込みの最中に追放する。直列化されていれば追放は書き込みを待つ。
  let kickDone = false;
  const kickPromise = fetch(`${base}/connect/instances/${instance.id}/participants/${member.id}`, {
    method: 'DELETE', headers: hostHeaders,
  }).then(async (res) => { kickDone = true; return res; });
  await new Promise((r) => setTimeout(r, 300));
  try {
    assert.equal(kickDone, false, '追放は書き込みの完了を待つ');
  } finally {
    // 失敗時も止めた書き込みを解放し、処理が残らないようにする。
    releasePut();
  }
  const putRes = await putPromise;
  assert.equal(putRes.status, 200, await putRes.clone().text());
  const kickRes = await kickPromise;
  assert.equal(kickRes.status, 200, await kickRes.clone().text());

  // 追放された後の書き込みは通らない。
  const afterRes = await fetch(`${base}/connect/instances/${instance.id}/memory`, {
    method: 'PUT', headers: memberHeaders, body: JSON.stringify({ memory: 'after-kick' }),
  });
  assert.equal(afterRes.status, 403);
  const stored = await db.getConnectInstanceById(instance.id);
  assert.equal(stored.memory, 'member-write', '参加中に書いた値は残る');
});
