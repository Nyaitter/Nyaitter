'use strict';

// 第83ラウンドC: Connect のブロック関係の素通り、Connect リアルタイムの
// 機能制限漏れ、ランキングへの検索除外・インポスターの露出を防ぐ。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const connectRouter = require('./connect');
const { realtimeFeatures } = require('../utils/featureAccess');

async function startApp(t, db) {
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('/connect', connectRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
}

async function sessionHeaders(db, userId) {
  const session = await new SessionManager({ dbAdapter: db }).createSession(userId, {});
  return { authorization: `Bearer ${session.token}`, 'content-type': 'application/json' };
}

test('ブロック関係のある相手のConnectインスタンスは一覧・詳細・参加・Memoryで使えない', async (t) => {
  const db = new InMemoryAdapter();
  const host = await db.createUser({ name: 'host' });
  const blocked = await db.createUser({ name: 'blocked' });
  const blocker = await db.createUser({ name: 'blocker' });
  db.users.get(host.id).block = [blocked.id];
  db.users.get(blocker.id).block = [host.id];

  const instance = await db.createConnectInstance({
    hostId: host.id, name: '公開', type: 'public', memory: 'secret-memory',
  });
  await db.createConnectParticipant({ instanceId: instance.id, userId: host.id, role: 'host' });
  // 参加後にブロックされた場合も、Memory は読めない。
  await db.createConnectParticipant({ instanceId: instance.id, userId: blocked.id, role: 'member' });

  const base = await startApp(t, db);
  const blockedHeaders = await sessionHeaders(db, blocked.id);
  const blockerHeaders = await sessionHeaders(db, blocker.id);

  const list = await fetch(`${base}/connect/instances`, { headers: blockedHeaders });
  assert.equal(list.status, 200);
  assert.deepEqual((await list.json()).instances, []);

  const detail = await fetch(`${base}/connect/instances/${instance.id}`, { headers: blockedHeaders });
  assert.equal(detail.status, 404);

  const join = await fetch(`${base}/connect/instances/${instance.id}/join`, {
    method: 'POST', headers: blockerHeaders, body: '{}',
  });
  assert.equal(join.status, 403);

  const memory = await fetch(`${base}/connect/instances/${instance.id}/memory`, { headers: blockedHeaders });
  assert.equal(memory.status, 403);
  assert.equal((await memory.json()).memory, undefined);
});

test('ブロック関係のある相手はConnectへ招待できない', async (t) => {
  const db = new InMemoryAdapter();
  const host = await db.createUser({ name: 'host' });
  const target = await db.createUser({ name: 'target' });
  db.users.get(target.id).block = [host.id];
  const instance = await db.createConnectInstance({ hostId: host.id, name: '招待制', type: 'invite' });
  await db.createConnectParticipant({ instanceId: instance.id, userId: host.id, role: 'host' });

  const base = await startApp(t, db);
  const res = await fetch(`${base}/connect/instances/${instance.id}/invites`, {
    method: 'POST',
    headers: await sessionHeaders(db, host.id),
    body: JSON.stringify({ user_ids: [target.id] }),
  });
  assert.equal(res.status, 403);
  assert.equal(await db.getConnectParticipant(instance.id, target.id), null);
});

test('Connectのリアルタイム参加とシグナリングは書き込み制限の対象になる', () => {
  assert.deepEqual(realtimeFeatures({ type: 'connect:join' }), ['write']);
  assert.deepEqual(realtimeFeatures({ type: 'connect:signal' }), ['write']);
  assert.deepEqual(realtimeFeatures({ type: 'connect:leave' }), []);
});

test('ランキングに検索除外とインポスターを出さず、順位にも数えない', async () => {
  const db = new InMemoryAdapter();
  const normal = await db.createUser({ name: 'normal' });
  const shadow = await db.createUser({ name: 'shadow' });
  const imposter = await db.createUser({ name: 'imposter', auth_provider: 'imposter' });
  const fan1 = await db.createUser({ name: 'fan1' });
  const fan2 = await db.createUser({ name: 'fan2' });
  db.users.get(shadow.id).shadow = true;
  await db.toggleFollow(fan1.id, shadow.id);
  await db.toggleFollow(fan2.id, shadow.id);
  await db.toggleFollow(fan1.id, imposter.id);
  await db.toggleFollow(fan2.id, imposter.id);
  await db.toggleFollow(fan1.id, normal.id);

  const ranking = await db.getRanking('followers', 50);
  const ids = ranking.map((row) => row.user_id);
  assert.equal(ids.includes(shadow.id), false);
  assert.equal(ids.includes(imposter.id), false);
  assert.equal(ids[0], normal.id);

  const mine = await db.getUserRanking('followers', normal.id);
  assert.equal(mine.rank, 1);
  assert.equal(mine.follower_count, 1);

  const shadowMine = await db.getUserRanking('followers', shadow.id);
  assert.equal(shadowMine.rank, null);
  assert.equal(shadowMine.follower_count, 2);
});
