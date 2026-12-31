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
let viewerId;
let memberId;
let plainId;
let blockedIds;

before(async () => {
  db = new InMemoryAdapter();
  const viewer = await db.createUser({ scid: 'win_viewer', name: 'Viewer', auth_provider: 'scratch' });
  const member = await db.createUser({ scid: 'win_member', name: 'Member', auth_provider: 'scratch' });
  const blockedByViewer = await db.createUser({ scid: 'win_blocked1', name: 'Blocked1', auth_provider: 'scratch' });
  const blockingViewer = await db.createUser({ scid: 'win_blocked2', name: 'Blocked2', auth_provider: 'scratch' });
  const plain = await db.createUser({ scid: 'win_plain', name: 'Plain', auth_provider: 'scratch' });
  blockedIds = [blockedByViewer.id, blockingViewer.id];
  viewerId = viewer.id;
  memberId = member.id;
  plainId = plain.id;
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

async function getWindow(id) {
  const res = await fetch(`${base}/dm/${id}?limit=100`, {
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(res.status, 200);
  return (await res.json()).dm[0];
}

test('窓取得ではブロック関係のある非メンバー著者の発言が両方向とも隠れる', async (t) => {
  const counts = t.mock.method(db, 'getGroupDmAuthorCounts');
  const record = await getWindow(dmId);
  assert.deepEqual(record.post.map((m) => m.content), ['msg 3', 'msg 4', 'msg 5']);
  assert.equal(record.message_count, 3);
  assert.equal(record.unread_count, 0);
  assert.deepEqual(counts.mock.calls.map(c => c.arguments[1]), [blockedIds]);
});

test('メンバーのうちミュートした著者だけを非メンバーの候補とともに集計する', async (t) => {
  t.mock.method(db, 'getMuteIds', async () => [memberId]);
  const counts = t.mock.method(db, 'getGroupDmAuthorCounts');
  const record = await getWindow(dmId);
  assert.deepEqual(record.post.map(m => m.content), ['msg 3', 'msg 5']);
  assert.equal(record.message_count, 2);
  assert.deepEqual(counts.mock.calls.map(c => c.arguments[1]), [[memberId, ...blockedIds]]);
});

test('ブロック元一覧の取得に失敗した窓取得では、全著者一覧を一度だけ読む', async (t) => {
  t.mock.method(db, 'getBlockerUserIds', async () => {
    throw new Error('blocker lookup unavailable');
  });
  const authors = t.mock.method(db, 'getGroupDmAuthorIds');
  const record = await getWindow(dmId);
  assert.deepEqual(record.post.map((m) => m.content), ['msg 3', 'msg 4', 'msg 5']);
  assert.equal(record.message_count, 3);
  assert.equal(record.unread_count, 0);
  assert.deepEqual(authors.mock.calls.map(c => c.arguments), [[dmId]]);
});

test('1対1のDM詳細は順位付けの取得を省き、相手だけをアイコンに返す', async (t) => {
  const profile = t.mock.method(db, 'getUserRecommendationProfile');
  const posts = t.mock.method(db, 'getRecentPostScoringRows');
  const follows = t.mock.method(db, 'getFollowRelationshipSnapshot');
  const record = await getWindow(dmId);
  assert.deepEqual(record.icon_member_ids, [memberId]);
  assert.equal(profile.mock.callCount(), 0);
  assert.equal(posts.mock.callCount(), 0);
  assert.equal(follows.mock.callCount(), 0);
});

test('グループDM詳細はフォロワーをメンバー順やID順より優先する', async (t) => {
  const [other, follower] = [memberId, plainId].sort((a, b) => b - a);
  await db.toggleFollow(follower, viewerId);
  const dm = await db.createGroupDm({ hostId: viewerId, member: [viewerId, other, follower] });
  const profile = t.mock.method(db, 'getUserRecommendationProfile');
  const posts = t.mock.method(db, 'getRecentPostScoringRows');
  const follows = t.mock.method(db, 'getFollowRelationshipSnapshot');
  const record = await getWindow(dm.id);
  assert.deepEqual(record.icon_member_ids, [follower, other]);
  assert.deepEqual(profile.mock.calls.map(c => c.arguments), [[viewerId, { extendedCandidateIds: [other, follower] }]]);
  assert.deepEqual(posts.mock.calls.map(c => c.arguments), [[100]]);
  assert.deepEqual(follows.mock.calls.map(c => c.arguments), [[viewerId, [other, follower]]]);
});
