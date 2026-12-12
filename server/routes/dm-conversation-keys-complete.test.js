'use strict';

// 会話鍵の新規作成は承認済みの全員分が揃っていないと受け付けないことの
// 回帰テスト。部分的な集合で新しい版を先取りされると、正規の更新が
// できなくなる。既存の版への後からの追加は部分的な集合でよい。

const assert = require('node:assert/strict');
const { test, before, after } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const config = require('../config');
const dmRouter = require('./dm');

const b64 = (char, length) => char.repeat(length);
const material = (seed) => ({
  public_key: b64(seed, 100),
  wrapped_private_key: b64(seed.toLowerCase(), 120),
  salt: b64('s', 22),
  challenge: b64(seed.toLowerCase(), 80),
  kdf_params: { algorithm: 'PBKDF2-HMAC-SHA256', iterations: 1200000 },
});

let server;
let base;
let db;
let aliceId;
let bobId;
let carolId;
let aliceToken;
let bobToken;
let carolToken;
let currentAnswer;

before(async () => {
  config.dm.e2eEnabled = true;
  db = new InMemoryAdapter();
  const alice = await db.createUser({ scid: 'ck_alice', name: 'Alice', auth_provider: 'scratch' });
  const bob = await db.createUser({ scid: 'ck_bob', name: 'Bob', auth_provider: 'scratch' });
  const carol = await db.createUser({ scid: 'ck_carol', name: 'Carol', auth_provider: 'scratch' });
  aliceId = alice.id;
  bobId = bob.id;
  carolId = carol.id;
  const sessions = new SessionManager({ dbAdapter: db });
  aliceToken = (await sessions.createSession(aliceId, {})).token;
  bobToken = (await sessions.createSession(bobId, {})).token;
  carolToken = (await sessions.createSession(carolId, {})).token;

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

async function call(method, path, token, body) {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function markReauthenticated(token) {
  const session = await db.getSessionByToken(SessionManager.hashToken(token));
  await db.setDmReauthenticatedUntil(
    session.userId,
    SessionManager.hashToken(token),
    new Date(Date.now() + 10 * 60 * 1000).toISOString(),
  );
}

async function saveMaterial(token, seed) {
  await markReauthenticated(token);
  const issued = await call('POST', '/dm/keys/challenge/answer', token, {});
  assert.equal(issued.status, 200);
  currentAnswer = issued.data.answer;
  return call('POST', '/dm/keys/setup', token, material(seed));
}

const entry = (userId, seed, recipientSeed) => ({
  user_id: userId,
  wrapped_key: b64(seed.toLowerCase(), 80),
  wrapper_public_key: b64(seed, 100),
  recipient_public_key: b64(recipientSeed, 100),
});

test('新しい版の会話鍵は承認済みの全員分が揃っていないと作れない', async () => {
  const aliceSetup = await saveMaterial(aliceToken, 'A');
  assert.equal(aliceSetup.status, 200);
  const bobSetup = await saveMaterial(bobToken, 'B');
  assert.equal(bobSetup.status, 200);

  const dm = await db.createGroupDm({
    hostId: aliceId,
    member: [aliceId, bobId],
    accepted: [aliceId, bobId],
    title: 'keys',
  });

  // Alice だけの部分的な集合で版1を作ろうとすると拒否される。
  const partial = await call('POST', `/dm/${dm.id}/keys`, aliceToken, {
    version: 1,
    entries: [entry(aliceId, 'A', 'A')],
  });
  assert.equal(partial.status, 400);

  // 全員分が揃えば作れる。
  const created = await call('POST', `/dm/${dm.id}/keys`, aliceToken, {
    version: 1,
    entries: [entry(aliceId, 'A', 'A'), entry(bobId, 'A', 'B')],
  });
  assert.equal(created.status, 200);
  assert.equal(created.data.created, true);
  assert.equal(created.data.current_version, 1);

  // 後から加入した Carol の分だけ既存の版へ追加できる。
  const carolSetup = await saveMaterial(carolToken, 'C');
  assert.equal(carolSetup.status, 200);
  await db.updateGroupDm(dm.id, { member: [aliceId, bobId, carolId], accepted: [aliceId, bobId, carolId] });
  const backfill = await call('POST', `/dm/${dm.id}/keys`, aliceToken, {
    version: 1,
    entries: [entry(carolId, 'A', 'C')],
  });
  assert.equal(backfill.status, 200);
  assert.equal(backfill.data.created, true);
});
