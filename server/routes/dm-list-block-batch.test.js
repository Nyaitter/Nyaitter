'use strict';

// DM 一覧のブロック判定を DM ごとに問い合わせず、全 DM 分を一括取得して判定する回帰テスト。
const assert = require('node:assert/strict');
const { test, before, after } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const config = require('../config');
const dmRouter = require('./dm');

config.dm.e2eEnabled = false;

let server;
let base;
let db;
let token;
let blockedMessageId;

before(async () => {
  db = new InMemoryAdapter();
  const viewer = await db.createUser({ scid: 'list_viewer', name: 'Viewer', auth_provider: 'scratch' });
  const members = [];
  for (let i = 1; i <= 5; i += 1) {
    members.push(await db.createUser({ scid: `list_member${i}`, name: `Member${i}`, auth_provider: 'scratch' }));
  }
  const blocked = await db.createUser({ scid: 'list_blocked', name: 'Blocked', auth_provider: 'scratch' });
  await db.toggleBlock(viewer.id, blocked.id);

  const dmA = await db.createGroupDm({ hostId: viewer.id, member: [viewer.id, members[0].id], title: 'a' });
  await db.updateGroupDm(dmA.id, { post: [
    { id: 'la1', userid: members[0].id, content: 'hello a', type: 'user', time: new Date(1700000001000).toISOString() },
  ] });
  const dmB = await db.createGroupDm({ hostId: viewer.id, member: [viewer.id, members[1].id, members[2].id], title: 'b' });
  blockedMessageId = 'lb2';
  await db.updateGroupDm(dmB.id, { post: [
    { id: 'lb1', userid: members[1].id, content: 'hello b', type: 'user', time: new Date(1700000002000).toISOString() },
    { id: blockedMessageId, userid: blocked.id, content: 'hidden', type: 'user', time: new Date(1700000003000).toISOString() },
  ] });
  const dmC = await db.createGroupDm({ hostId: viewer.id, member: [viewer.id, members[3].id, members[4].id], title: 'c' });
  await db.updateGroupDm(dmC.id, { post: [
    { id: 'lc1', userid: members[4].id, content: 'hello c', type: 'user', time: new Date(1700000004000).toISOString() },
  ] });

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

test('GET /dm はブロック判定を一括で行い、ブロック相手の発言は一覧でも隠す', async () => {
  let blockListCalls = 0;
  const original = db.getUsersBlockListsByIds.bind(db);
  db.getUsersBlockListsByIds = async (...args) => {
    blockListCalls += 1;
    return original(...args);
  };
  try {
    const res = await fetch(`${base}/dm`, {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.dm.length, 3);
    const dmB = body.dm.find((dm) => dm.title === 'b');
    assert.ok(dmB, 'DM b が返る');
    assert.ok(!dmB.post.some((message) => message.id === blockedMessageId), 'ブロック相手の発言は隠れる');
    // 一覧全体の一括取得が1回、ブロック関係のある会話の全履歴確認が1回。
    // DM の数だけ問い合わせる従来の N+1 にはならない。
    assert.equal(blockListCalls, 2, 'DM ごとではなく一括で取得する');
  } finally {
    db.getUsersBlockListsByIds = original;
  }
});
