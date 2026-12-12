'use strict';

// 暗号化メッセージの編集（封筒の差し替え）のテスト。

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
let aliceToken;
let bobToken;
let dmId;

// 初回設定とリセットは本人確認が要るため、済んだ状態を直接記録する。
async function markReauthenticated(token) {
  const session = await db.getSessionByToken(SessionManager.hashToken(token));
  await db.setDmReauthenticatedUntil(
    session.userId,
    SessionManager.hashToken(token),
    new Date(Date.now() + 10 * 60 * 1000).toISOString(),
  );
}

before(async () => {
  config.dm.e2eEnabled = true;
  db = new InMemoryAdapter();
  const alice = await db.createUser({ scid: 'edit_alice', name: 'Alice', auth_provider: 'scratch' });
  const bob = await db.createUser({ scid: 'edit_bob', name: 'Bob', auth_provider: 'scratch' });
  aliceId = alice.id;
  bobId = bob.id;
  const sessions = new SessionManager({ dbAdapter: db });
  aliceToken = (await sessions.createSession(aliceId, {})).token;
  bobToken = (await sessions.createSession(bobId, {})).token;

  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('/dm', dmRouter);
  server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  base = `http://127.0.0.1:${server.address().port}`;

  for (const [token, seed] of [[aliceToken, 'A'], [bobToken, 'B']]) {
    await markReauthenticated(token);
    const issued = await call('POST', '/dm/keys/challenge/answer', token, {});
    assert.equal(issued.status, 200);
    const setup = await call('POST', '/dm/keys/setup', token, material(seed));
    assert.equal(setup.status, 200);
  }

  const dm = await db.createGroupDm({
    hostId: aliceId,
    member: [aliceId, bobId],
    accepted: [aliceId, bobId],
    title: 'e2e-edit',
  });
  dmId = dm.id;
  const entry = (userId, seed) => ({
    user_id: userId,
    wrapped_key: b64('w', 80),
    wrapper_public_key: b64('W', 100),
    recipient_public_key: b64(seed, 100),
  });
  const created = await call('POST', `/dm/${dmId}/keys`, aliceToken, {
    version: 1,
    entries: [entry(aliceId, 'A'), entry(bobId, 'B')],
  });
  assert.equal(created.status, 200);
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

test('暗号化メッセージは封筒の差し替えで編集でき、添付が残る', async () => {
  const containerKey = `attachments/${aliceId}/0123456789abcdef0123456789abcdef--n-YWJj.nye`;
  const sent = await call('POST', `/dm/${dmId}/messages`, aliceToken, {
    message: {
      type: 'user',
      content: '',
      e2e: { v: 2, kv: 1, iv: b64('i', 16), data: b64('d', 100) },
      attachments: [{ id: containerKey, e2e: { v: 1, kv: 1 } }],
    },
  });
  assert.equal(sent.status, 201);
  const messageId = sent.data.message.id;

  const editedEnvelope = { v: 2, kv: 1, iv: b64('j', 16), data: b64('e', 120) };
  const edited = await call('PATCH', `/dm/${dmId}/messages/${messageId}`, aliceToken, {
    e2e: editedEnvelope,
  });
  assert.equal(edited.status, 200);
  assert.deepEqual(edited.data.message.e2e, editedEnvelope);
  assert.equal(edited.data.message.content, '');
  assert.deepEqual(edited.data.message.attachments, [
    { id: containerKey, e2e: { v: 1, kv: 1 } },
  ]);
  assert.ok(edited.data.message.edited_at);

  // 平文への格下げはできない
  const downgrade = await call('PATCH', `/dm/${dmId}/messages/${messageId}`, aliceToken, {
    content: 'plaintext',
  });
  assert.equal(downgrade.status, 403);

  // 平文と封筒の同時送信は受け付けない
  const mixed = await call('PATCH', `/dm/${dmId}/messages/${messageId}`, aliceToken, {
    content: 'plaintext',
    e2e: editedEnvelope,
  });
  assert.equal(mixed.status, 400);

  // 現在の会話鍵でない封筒は受け付けない
  const wrongKv = await call('PATCH', `/dm/${dmId}/messages/${messageId}`, aliceToken, {
    e2e: { ...editedEnvelope, kv: 2 },
  });
  assert.equal(wrongKv.status, 400);

  // 他人のメッセージは編集できない
  const other = await call('PATCH', `/dm/${dmId}/messages/${messageId}`, bobToken, {
    e2e: editedEnvelope,
  });
  assert.equal(other.status, 403);
});

test('平文メッセージへ封筒の編集はできない', async () => {
  const dm = await db.createGroupDm({
    hostId: aliceId,
    member: [aliceId],
    accepted: [aliceId],
    title: 'plain-edit',
  });
  const entry = {
    user_id: aliceId,
    wrapped_key: b64('w', 80),
    wrapper_public_key: b64('W', 100),
    recipient_public_key: b64('A', 100),
  };
  const created = await call('POST', `/dm/${dm.id}/keys`, aliceToken, {
    version: 1,
    entries: [entry],
  });
  assert.equal(created.status, 200);

  // 平文メッセージを直接置く
  const stored = await db.getGroupDm(dm.id);
  const plainMessage = {
    id: 'plain-1', type: 'user', userid: aliceId, content: 'hello',
    created_at: new Date().toISOString(),
  };
  await db.updateGroupDm(dm.id, { post: [...(stored.post || []), plainMessage] });

  const edited = await call('PATCH', `/dm/${dm.id}/messages/plain-1`, aliceToken, {
    e2e: { v: 2, kv: 1, iv: b64('j', 16), data: b64('e', 120) },
  });
  assert.equal(edited.status, 403);
});
