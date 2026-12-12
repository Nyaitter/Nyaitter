'use strict';

// DMゲート監査の回帰テスト。未証明の資格情報で本文へ届かないことを見る。

const assert = require('node:assert/strict');
const { test, before, after } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const NyaitterAuthManager = require('../services/auth/NyaitterAuthManager');
const config = require('../config');
const dmRouter = require('./dm');
const authRouter = require('./auth');
const nyaitterAuthRouter = require('./nyaitterAuth');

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
let alice;
let bob;
let carol;
let aliceAnswer;
let aliceBotToken;
let secretDmId;

async function call(method, path, token, body) {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function makeUser(scid) {
  const user = await db.createUser({ scid, name: scid, auth_provider: 'scratch' });
  const sessions = new SessionManager({ dbAdapter: db });
  return {
    id: user.id,
    token: (await sessions.createSession(user.id, {})).token,
    secondToken: (await sessions.createSession(user.id, {})).token,
  };
}

// 初回設定とリセットは本人確認が要るため、済んだ状態を直接記録する。
async function markReauthenticated(token) {
  const session = await db.getSessionByToken(SessionManager.hashToken(token));
  await db.setDmReauthenticatedUntil(
    session.userId,
    SessionManager.hashToken(token),
    new Date(Date.now() + 10 * 60 * 1000).toISOString(),
  );
}

async function setupKey(user, seed) {
  await markReauthenticated(user.token);
  const issued = await call('POST', '/dm/keys/challenge/answer', user.token, {});
  assert.equal(issued.status, 200);
  const setup = await call('POST', '/dm/keys/setup', user.token, material(seed));
  assert.equal(setup.status, 200);
  return issued.data.answer;
}

async function prove(token, answer) {
  const proved = await call('POST', '/dm/keys/prove', token, { answer });
  assert.equal(proved.status, 200);
  const rotated = await call('POST', '/dm/keys/challenge', token, { challenge: b64('r', 80) });
  assert.equal(rotated.status, 200);
  return proved.data.answer;
}

async function makeAppToken(user, appId, scopes) {
  const manager = new NyaitterAuthManager({ dbAdapter: db });
  const request = await manager.createAuthorizationRequest({
    app_id: appId,
    api_token: `${appId}-secret`,
    name: appId,
    redirect_uri: 'https://example.com/callback',
    scopes,
  }, null);
  const approved = await manager.approveAuthorization(request.request_id, user.id, scopes);
  const exchanged = await manager.exchangeCodeForToken(
    { app_id: appId, api_token: `${appId}-secret`, code: approved.code }, db,
  );
  return exchanged.access_token;
}

before(async () => {
  config.dm.e2eEnabled = true;
  db = new InMemoryAdapter();
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.locals.storageAdapter = {
    upload: async ({ folder, fileName }) => ({ id: `${folder}/${fileName}` }),
  };
  app.use('/dm', dmRouter);
  app.use('/auth', authRouter);
  app.use('/nyaitter-auth', nyaitterAuthRouter);
  server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  base = `http://127.0.0.1:${server.address().port}`;

  alice = await makeUser('audit_alice');
  bob = await makeUser('audit_bob');
  carol = await makeUser('audit_carol');
  aliceAnswer = await setupKey(alice, 'A');
  await setupKey(bob, 'B');
  const dm = await db.createGroupDm({
    hostId: alice.id,
    member: [alice.id, bob.id],
    accepted: [alice.id, bob.id],
    title: 'audit-secret',
  });
  secretDmId = dm.id;
  await db.appendToGroupDm(dm.id, {
    id: 'audit-m1', type: 'user', userid: bob.id, content: 'AUDIT_SECRET',
    created_at: new Date().toISOString(),
  }, bob.id);
});

after(() => server.close());

test('未証明セッションから発行した資格情報では設定済みアカウントのDMを読めない', async () => {
  const stolen = await call('GET', `/dm/${secretDmId}`, alice.secondToken);
  assert.equal(stolen.status, 403);

  const mintBot = await call('POST', '/auth/bot-tokens', alice.secondToken, { name: 'backdoor' });
  assert.equal(mintBot.status, 403);
  assert.equal(mintBot.data.code, 'dm-key-proof-required');
  assert.equal(mintBot.data.token, undefined);

  const manager = new NyaitterAuthManager({ dbAdapter: db });
  const dmRequest = await manager.createAuthorizationRequest({
    app_id: 'audit-dm-app',
    api_token: 'audit-dm-app-secret',
    name: 'Audit DM App',
    redirect_uri: 'https://example.com/callback',
    scopes: ['dm:read', 'continuous_access'],
  }, null);
  const approveDm = await call('POST', '/nyaitter-auth/approve', alice.secondToken, {
    request_id: dmRequest.request_id,
    granted_scopes: ['dm:read', 'continuous_access'],
  });
  assert.equal(approveDm.status, 403);
  assert.equal(approveDm.data.code, 'dm-key-proof-required');

  // DMを含まない連携の承認は未証明でも通る
  const profileRequest = await manager.createAuthorizationRequest({
    app_id: 'audit-profile-app',
    api_token: 'audit-profile-app-secret',
    name: 'Audit Profile App',
    redirect_uri: 'https://example.com/callback',
    scopes: ['profile:read', 'continuous_access'],
  }, null);
  const approveProfile = await call('POST', '/nyaitter-auth/approve', alice.secondToken, {
    request_id: profileRequest.request_id,
    granted_scopes: ['profile:read', 'continuous_access'],
  });
  assert.equal(approveProfile.status, 200);

  // 証明済み端末からは発行できる。発行直後のBotは証明するまで読めない
  const minted = await call('POST', '/auth/bot-tokens', alice.token, { name: 'audit-bot' });
  assert.equal(minted.status, 200);
  aliceBotToken = minted.data.token;
  const botRead = await call('GET', `/dm/${secretDmId}`, aliceBotToken);
  assert.equal(botRead.status, 403);
  assert.ok(!JSON.stringify(botRead.data).includes('AUDIT_SECRET'));
  const botList = await call('GET', '/dm', aliceBotToken);
  assert.ok(!JSON.stringify(botList.data).includes('AUDIT_SECRET'));

  aliceAnswer = await prove(aliceBotToken, aliceAnswer);
  const botProvedRead = await call('GET', `/dm/${secretDmId}`, aliceBotToken);
  assert.equal(botProvedRead.status, 200);
  assert.ok(JSON.stringify(botProvedRead.data).includes('AUDIT_SECRET'));

  // アプリトークンには証明手段が無いため、設定済みでは読めない
  const appToken = await makeAppToken(alice, 'audit-existing-app', ['dm:read', 'dm:write', 'continuous_access']);
  const appRead = await call('GET', `/dm/${secretDmId}`, appToken);
  assert.equal(appRead.status, 403);
  assert.equal(appRead.data.code, 'dm-key-proof-required');
  const appList = await call('GET', '/dm', appToken);
  assert.ok(!JSON.stringify(appList.data).includes('AUDIT_SECRET'));
  const appSend = await call('POST', `/dm/${secretDmId}/messages`, appToken, {
    message: { type: 'user', content: 'hello' },
  });
  assert.equal(appSend.status, 403);
});

test('キーコード未設定アカウントのBotと連携アプリは従来どおりDMを使える', async () => {
  const dm = await db.createGroupDm({
    hostId: alice.id,
    member: [alice.id, carol.id],
    accepted: [alice.id, carol.id],
    title: 'audit-unconfigured',
  });
  await db.appendToGroupDm(dm.id, {
    id: 'audit-m2', type: 'user', userid: alice.id, content: 'UNCONFIGURED_SECRET',
    created_at: new Date().toISOString(),
  }, alice.id);

  const minted = await call('POST', '/auth/bot-tokens', carol.token, { name: 'carol-bot' });
  assert.equal(minted.status, 200);
  const botRead = await call('GET', `/dm/${dm.id}`, minted.data.token);
  assert.equal(botRead.status, 200);
  assert.ok(JSON.stringify(botRead.data).includes('UNCONFIGURED_SECRET'));
  const botSend = await call('POST', `/dm/${dm.id}/messages`, minted.data.token, {
    message: { type: 'user', content: 'bot hello' },
  });
  assert.equal(botSend.status, 201);

  const appToken = await makeAppToken(carol, 'audit-carol-app', ['dm:read', 'continuous_access']);
  const appRead = await call('GET', `/dm/${dm.id}`, appToken);
  assert.equal(appRead.status, 200);
  assert.ok(JSON.stringify(appRead.data).includes('UNCONFIGURED_SECRET'));
});

test('招待受諾前は履歴も最新メッセージも返らず、拒否にも証明が要る', async () => {
  const dave = await makeUser('audit_dave');
  await setupKey(dave, 'D');
  const dm = await db.createGroupDm({
    hostId: alice.id,
    member: [alice.id, dave.id],
    accepted: [alice.id],
    title: 'audit-pending',
  });
  await db.appendToGroupDm(dm.id, {
    id: 'audit-m3', type: 'user', userid: alice.id, content: 'PENDING_SECRET',
    created_at: new Date().toISOString(),
  }, alice.id);

  const detail = await call('GET', `/dm/${dm.id}`, dave.token);
  assert.equal(detail.status, 200);
  assert.ok(!JSON.stringify(detail.data).includes('PENDING_SECRET'));
  assert.deepEqual(detail.data.dm[0].post, []);
  assert.equal(detail.data.dm[0].latest_message, null);
  assert.equal(detail.data.dm[0].message_count, 0);

  const list = await call('GET', '/dm', dave.token);
  const listed = list.data.dm.find((entry) => String(entry.id) === String(dm.id));
  assert.equal(listed.latest_message, null);
  assert.ok(!JSON.stringify(list.data).includes('PENDING_SECRET'));

  const declineUnproved = await call('POST', `/dm/${dm.id}/decline`, dave.secondToken, {});
  assert.equal(declineUnproved.status, 403);
  assert.equal(declineUnproved.data.code, 'dm-key-proof-required');

  const accepted = await call('POST', `/dm/${dm.id}/accept`, dave.token, {});
  assert.equal(accepted.status, 200);
  const afterAccept = await call('GET', `/dm/${dm.id}`, dave.token);
  assert.ok(JSON.stringify(afterAccept.data).includes('PENDING_SECRET'));

  const second = await db.createGroupDm({
    hostId: alice.id,
    member: [alice.id, dave.id, bob.id],
    accepted: [alice.id, bob.id],
    title: 'audit-pending-decline',
  });
  const declined = await call('POST', `/dm/${second.id}/decline`, dave.token, {});
  assert.equal(declined.status, 200);
});

test('会話鍵は登録済み公開鍵宛ての分だけ保存できる', async () => {
  const entry = (userId, recipientSeed) => ({
    user_id: userId,
    wrapped_key: b64('w', 80),
    wrapper_public_key: b64('W', 100),
    recipient_public_key: b64(recipientSeed, 100),
  });
  const mismatch = await call('POST', `/dm/${secretDmId}/keys`, alice.token, {
    version: 1,
    entries: [entry(alice.id, 'A'), entry(bob.id, 'R')],
  });
  assert.equal(mismatch.status, 400);

  const matched = await call('POST', `/dm/${secretDmId}/keys`, alice.token, {
    version: 1,
    entries: [entry(alice.id, 'A'), entry(bob.id, 'B')],
  });
  assert.equal(matched.status, 200);
  assert.equal(matched.data.created, true);

  // 未登録の受信者宛ては保存できない
  const mixed = await db.createGroupDm({
    hostId: alice.id,
    member: [alice.id, carol.id, bob.id],
    accepted: [alice.id, carol.id, bob.id],
    title: 'audit-mixed-keys',
  });
  const unregistered = await call('POST', `/dm/${mixed.id}/keys`, alice.token, {
    version: 1,
    entries: [entry(carol.id, 'X')],
  });
  assert.equal(unregistered.status, 400);
});

test('本文データ付き添付で暗号化添付の検査を回避できない', async () => {
  const dataAttachment = {
    data: Buffer.from('plain-bytes').toString('base64'),
    fileName: 'plain.txt',
    contentType: 'text/plain',
    e2e: { v: 1, kv: 1 },
  };
  const e2eSend = await call('POST', `/dm/${secretDmId}/messages`, alice.token, {
    message: {
      type: 'user',
      content: '',
      e2e: { v: 2, kv: 1, iv: b64('i', 16), data: b64('d', 100) },
      attachments: [dataAttachment],
    },
  });
  assert.equal(e2eSend.status, 400);

  const mixed = await db.createGroupDm({
    hostId: alice.id,
    member: [alice.id, carol.id],
    accepted: [alice.id, carol.id],
    title: 'audit-attachment-data',
  });
  const plainSend = await call('POST', `/dm/${mixed.id}/messages`, alice.token, {
    message: { type: 'user', content: 'hello', attachments: [dataAttachment] },
  });
  assert.equal(plainSend.status, 400);

  // 暗号化の印が無い本文データ付き添付は従来どおり送れる
  const { e2e: _e2e, ...plainAttachment } = dataAttachment;
  const okSend = await call('POST', `/dm/${mixed.id}/messages`, alice.token, {
    message: { type: 'user', content: 'hello', attachments: [plainAttachment] },
  });
  assert.equal(okSend.status, 201);

  // 証明済みBotも全員設定済みの会話へ平文を送れない
  const botPlain = await call('POST', `/dm/${secretDmId}/messages`, aliceBotToken, {
    message: { type: 'user', content: 'bot plain' },
  });
  assert.equal(botPlain.status, 400);
  assert.equal(botPlain.data.error, 'dm-e2e-required');
});

test('ブロック相手が退出しても未読数から存在が漏れない', async () => {
  const eve = await makeUser('audit_eve');
  const frank = await makeUser('audit_frank');
  const grace = await makeUser('audit_grace');
  const dm = await db.createGroupDm({
    hostId: eve.id,
    member: [eve.id, frank.id, grace.id],
    accepted: [eve.id, frank.id, grace.id],
    title: 'audit-blocked-unread',
  });
  await db.appendToGroupDm(dm.id, {
    id: 'audit-m4', type: 'user', userid: frank.id, content: 'blocked hello',
    created_at: new Date().toISOString(),
  }, frank.id);
  await db.appendToGroupDm(dm.id, {
    id: 'audit-m5', type: 'user', userid: grace.id, content: 'grace hello',
    created_at: new Date().toISOString(),
  }, grace.id);
  await db.leaveGroupDm(dm.id, frank.id);
  await db.toggleBlock(eve.id, frank.id);

  const control = await db.createGroupDm({
    hostId: eve.id,
    member: [eve.id, grace.id],
    accepted: [eve.id, grace.id],
    title: 'audit-control-unread',
  });
  await db.appendToGroupDm(control.id, {
    id: 'audit-m6', type: 'user', userid: grace.id, content: 'control hello',
    created_at: new Date().toISOString(),
  }, grace.id);

  const total = await call('GET', '/dm/unread', eve.token);
  assert.equal(total.data.unread_count, 1);
  const counts = await call('GET', '/dm/unread-counts', eve.token);
  assert.equal(counts.data.unread_by_dm[String(dm.id)], 0);
  assert.equal(counts.data.unread_by_dm[String(control.id)], 1);
  assert.equal(counts.data.unread_total, 1);
  const list = await call('GET', '/dm', eve.token);
  assert.equal(list.data.dm.find((entry) => String(entry.id) === String(dm.id)).unread_count, 0);
  assert.equal(list.data.dm.find((entry) => String(entry.id) === String(control.id)).unread_count, 1);
});
