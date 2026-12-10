'use strict';

// グループDMの窓取得で、メンバーでない著者とのブロック関係が
// 方向を問わず従来どおり隠されることの回帰テスト。

const assert = require('node:assert/strict');
const { test, before, after } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const config = require('../config');
const dmRouter = require('./dm');

// 窓取得の検証のため、キーコードのゲートは切っておく
config.dm.e2eEnabled = false;

let server;
let base;
let db;
let token;
let dmId;

before(async () => {
  db = new InMemoryAdapter();
  const viewer = await db.createUser({ scid: 'win_viewer', name: 'Viewer', auth_provider: 'scratch' });
  const member = await db.createUser({ scid: 'win_member', name: 'Member', auth_provider: 'scratch' });
  const blockedByViewer = await db.createUser({ scid: 'win_blocked1', name: 'Blocked1', auth_provider: 'scratch' });
  const blockingViewer = await db.createUser({ scid: 'win_blocked2', name: 'Blocked2', auth_provider: 'scratch' });
  const plain = await db.createUser({ scid: 'win_plain', name: 'Plain', auth_provider: 'scratch' });
  await db.toggleBlock(viewer.id, blockedByViewer.id);
  await db.toggleBlock(blockingViewer.id, viewer.id);

  const dm = await db.createGroupDm({ hostId: viewer.id, member: [viewer.id, member.id], title: 'g' });
  dmId = dm.id;
  const messages = [];
  let seq = 0;
  const push = (uid) => messages.push({
    id: `wm${++seq}`, userid: uid, content: `msg ${seq}`, type: 'user',
    time: new Date(1700000000000 + seq * 1000).toISOString(),
  });
  push(blockedByViewer.id);
  push(blockingViewer.id);
  push(plain.id);
  push(member.id);
  push(viewer.id);
  await db.updateGroupDm(dm.id, { post: messages });

  const session = await new SessionManager({ dbAdapter: db }).createSession(viewer.id, {});
  token = session.token;
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('/dm', dmRouter);
  server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

test('窓取得ではブロック関係のある非メンバー著者の発言が両方向とも隠れる', async () => {
  const res = await fetch(`${base}/dm/${dmId}?limit=100`, {
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  const record = body.dm[0];
  assert.deepEqual(record.post.map((m) => m.content), ['msg 3', 'msg 4', 'msg 5']);
  assert.equal(record.message_count, 3);
  assert.equal(record.unread_count, 0);
});
