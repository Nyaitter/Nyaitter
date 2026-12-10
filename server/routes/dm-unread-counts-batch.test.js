'use strict';

// DM未読サマリー（/dm/unread-counts）で、ブロック関係の判定が
// DMごとの取得にならず一括で行われ、結果が従来と一致することの回帰テスト。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const dmRouter = require('./dm');

async function startApp(db) {
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('/dm', dmRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return server;
}

test('unread-counts はブロック判定を一括で行い結果が従来と一致する', async (t) => {
  const db = new InMemoryAdapter();
  const viewer = await db.createUser({ scid: 'uc_viewer', name: 'Viewer', auth_provider: 'scratch' });
  const plain = await db.createUser({ scid: 'uc_plain', name: 'Plain', auth_provider: 'scratch' });
  const blockedByViewer = await db.createUser({ scid: 'uc_blocked', name: 'Blocked', auth_provider: 'scratch' });
  const blockingViewer = await db.createUser({ scid: 'uc_blocking', name: 'Blocking', auth_provider: 'scratch' });
  await db.toggleBlock(viewer.id, blockedByViewer.id);
  await db.toggleBlock(blockingViewer.id, viewer.id);

  const dmPlain = await db.createGroupDm({
    hostId: viewer.id, member: [viewer.id, plain.id], title: 'a', unread: { [viewer.id]: 3 },
  });
  const dmBlocked = await db.createGroupDm({
    hostId: viewer.id, member: [viewer.id, blockedByViewer.id], title: 'b', unread: { [viewer.id]: 5 },
  });
  const dmBlocking = await db.createGroupDm({
    hostId: viewer.id, member: [viewer.id, blockingViewer.id], title: 'c', unread: { [viewer.id]: 7 },
  });
  const dmNotAccepted = await db.createGroupDm({
    hostId: plain.id, member: [viewer.id, plain.id], accepted: [plain.id], title: 'd', unread: { [viewer.id]: 9 },
  });
  // 未読のないDMはブロック判定の対象にならない。
  await db.createGroupDm({
    hostId: viewer.id, member: [viewer.id, blockedByViewer.id], title: 'e', unread: { [viewer.id]: 0 },
  });

  let batchCalls = 0;
  const origBatch = db.getUsersBlockListsByIds.bind(db);
  db.getUsersBlockListsByIds = async (...args) => { batchCalls += 1; return origBatch(...args); };

  const session = await new SessionManager({ dbAdapter: db }).createSession(viewer.id, {});
  const server = await startApp(db);
  t.after(() => server.close());
  const res = await fetch(`http://127.0.0.1:${server.address().port}/dm/unread-counts`, {
    headers: { authorization: `Bearer ${session.token}` },
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.unread_by_dm[dmPlain.id], 3);
  assert.equal(body.unread_by_dm[dmBlocked.id], 0);
  assert.equal(body.unread_by_dm[dmBlocking.id], 0);
  assert.equal(body.unread_by_dm[dmNotAccepted.id], 0);
  assert.equal(body.unread_total, 3);
  assert.equal(batchCalls, 1, `ブロック判定の一括取得は1回だけ (actual: ${batchCalls})`);
});
