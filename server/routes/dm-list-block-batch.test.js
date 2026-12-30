'use strict';

// DM 一覧のブロック判定を DM ごとに問い合わせず、全 DM 分を一括取得して判定する回帰テスト。
const assert = require('node:assert/strict');
const { test, before, after } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const PostgresAdapter = require('../adapters/database/postgres/PostgresAdapter');
const SessionManager = require('../services/auth/SessionManager');
const config = require('../config');
const dmRouter = require('./dm');

config.dm.e2eEnabled = false;

let server;
let base;
let db;
let token;
let blockedMessageId;
let viewerId;
let firstDmId;

before(async () => {
  db = new InMemoryAdapter();
  const viewer = await db.createUser({ scid: 'list_viewer', name: 'Viewer', auth_provider: 'scratch' });
  viewerId = viewer.id;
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
  for (const [index, dm] of [dmA, dmB, dmC].entries()) {
    const stored = db.groupDms.get(dm.id);
    stored.time = new Date(1700000000000 - index * 1000).toISOString();
    stored.unread[viewer.id] = 1;
  }
  firstDmId = dmA.id;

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

test('DM 一覧は表示ページに含まれる会話の未読著者だけを取得する', async (t) => {
  const lookup = t.mock.method(db, 'getGroupDmVisibilityDataForUser');
  const res = await fetch(`${base}/dm?limit=1`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(lookup.mock.calls.map((call) => call.arguments), [[viewerId, [String(firstDmId)]]]);
  assert.deepEqual(body.dm.map((dm) => [dm.id, dm.unread_count]), [[firstDmId, 1]]);
  assert.equal(body.unread_total, 1);
  assert.equal((await lookup.mock.calls[0].result).length, 1);
  assert.equal((await db.getGroupDmVisibilityDataForUser(viewerId)).length, 3);
});

test('全会話の未読著者が返ってもページ外の著者はブロック照会に加えない', async (t) => {
  const page = await db.getGroupDmsForUser(viewerId, { limit: 1 });
  const visibility = await db.getGroupDmVisibilityDataForUser(viewerId);
  assert.ok(visibility.flatMap((row) => row.unread_author_ids).some((id) => !page[0].member.includes(id)));
  t.mock.method(db, 'getGroupDmVisibilityDataForUser', async () => visibility);
  const blocks = t.mock.method(db, 'getUsersBlockListsByIds');
  const res = await fetch(`${base}/dm?limit=1`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(res.status, 200);
  assert.deepEqual(blocks.mock.calls.map((call) => new Set(call.arguments[0])), [new Set(page[0].member)]);
});

test('PostgreSQL はメンバー条件を保って対象会話を SQL で絞る', async (t) => {
  const db = new PostgresAdapter({});
  db._groupDmMessagesTableReady = async () => true;
  const query = t.mock.fn(async () => ({ rows: [] }));
  db.pool = { query };
  await db.getGroupDmVisibilityDataForUser(7, ['b', 'a', 'b']);
  await db.getGroupDmVisibilityDataForUser(7);
  await db.getGroupDmVisibilityDataForUser(7, []);
  assert.equal(query.mock.callCount(), 2);
  const [[pageSql, pageParams], [allSql, allParams]] = query.mock.calls.map((call) => call.arguments);
  assert.match(pageSql, /member @> ARRAY\[\$1\]/);
  assert.match(pageSql, /id = ANY\(\$3::text\[\]\)/);
  assert.deepEqual(pageParams, [7, '7', ['a', 'b']]);
  assert.doesNotMatch(allSql, /id = ANY/);
  assert.deepEqual(allParams, [7, '7']);
});
