'use strict';

// キーコードによる鍵管理と会話鍵の保存・回転・送信検査のテスト。

const assert = require('node:assert/strict');
const { test, before, after } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const BotTokenManager = require('../services/auth/BotTokenManager');
const { NyaitterAuthManager } = require('../services/auth/fixtures/nyaitterAuth');
const config = require('../config');
const crypto = require('node:crypto');
const dmRouter = require('./dm');

const b64 = (char, length) => char.repeat(length);
const material = (seed) => ({
  public_key: b64(seed, 100),
  wrapped_private_key: b64(seed.toLowerCase(), 120),
  salt: b64('s', 22),
  challenge: b64(seed.toLowerCase(), 80),
  kdf_params: { algorithm: 'PBKDF2-HMAC-SHA256', iterations: 1200000 },
});
const wrongAnswer = () => crypto.randomBytes(32).toString('base64url');

let server;
let base;
let db;
let aliceId;
let bobId;
let carolId;
let aliceToken;
let aliceSecondToken;
let bobToken;
let botToken;
let appToken;

before(async () => {
  config.dm.e2eEnabled = true;
  db = new InMemoryAdapter();
  const alice = await db.createUser({ scid: 'alice_user', name: 'Alice', auth_provider: 'scratch' });
  const bob = await db.createUser({ scid: 'bob_user', name: 'Bob', auth_provider: 'scratch' });
  const carol = await db.createUser({ scid: 'carol_user', name: 'Carol', auth_provider: 'scratch' });
  aliceId = alice.id;
  bobId = bob.id;
  carolId = carol.id;
  const sessions = new SessionManager({ dbAdapter: db });
  aliceToken = (await sessions.createSession(aliceId, {})).token;
  aliceSecondToken = (await sessions.createSession(aliceId, {})).token;
  bobToken = (await sessions.createSession(bobId, {})).token;
  botToken = (await new BotTokenManager({ dbAdapter: db }).createBotToken(aliceId, { name: 'bot' })).token;
  const authManager = new NyaitterAuthManager({ dbAdapter: db });
  const authRequest = await authManager.createAuthorizationRequest({
    app_id: 'app-key-code',
    api_token: 'app-token-key-code',
    name: 'App Key Code',
    redirect_uri: 'https://example.com/callback',
    scopes: ['profile:read', 'continuous_access'],
  }, null);
  const approved = await authManager.approveAuthorization(authRequest.request_id, aliceId, ['profile:read', 'continuous_access']);
  appToken = (await authManager.exchangeCodeForToken(
    { app_id: 'app-key-code', api_token: 'app-token-key-code', code: approved.code }, db,
  )).access_token;
  assert.ok(appToken);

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

let currentAnswer;
async function saveMaterial(token, path, seed, extra = {}) {
  const issued = await call('POST', '/dm/keys/challenge/answer', token, {});
  assert.equal(issued.status, 200);
  currentAnswer = issued.data.answer;
  return call('POST', path, token, { ...material(seed), ...extra });
}
async function prove(token, answer) {
  const challenge = await call('GET', '/dm/keys/challenge', token);
  if (challenge.status !== 200) return challenge;
  const proved = await call('POST', '/dm/keys/prove', token, { answer });
  if (proved.status === 200) {
    currentAnswer = proved.data.answer;
    const rotated = await call('POST', '/dm/keys/challenge', token, { challenge: b64('r', 80) });
    assert.equal(rotated.status, 200);
  }
  return proved;
}

test('未証明のセッションでも本人確認なしで初回設定とリセットができる', async () => {
  const fresh = await db.createUser({ scid: 'no_reauth_user', name: 'NoReauth', auth_provider: 'scratch' });
  const sessions = new SessionManager({ dbAdapter: db });
  const freshToken = (await sessions.createSession(fresh.id, {})).token;
  const state = await call('GET', '/dm/keys/material', freshToken);
  assert.equal(state.data.configured, false);
  assert.equal(state.data.proved, false);
  assert.equal('reauthenticated' in state.data, false);

  const setup = await saveMaterial(freshToken, '/dm/keys/setup', 'Z');
  assert.equal(setup.status, 200);

  const reset = await saveMaterial(freshToken, '/dm/keys/reset', 'Y');
  assert.equal(reset.status, 200);
  assert.equal(reset.data.version, 2);
});

test('設定した端末は証明済みで、別端末は証明するまで包んだ秘密鍵を受け取れない', async () => {
  const beforeSetup = await call('GET', '/dm/keys/material', aliceToken);
  assert.equal(beforeSetup.data.configured, false);

  const setup = await saveMaterial(aliceToken, '/dm/keys/setup', 'A');
  assert.equal(setup.status, 200);
  assert.equal(setup.data.version, 1);

  const answerBefore = currentAnswer;
  const again = await saveMaterial(aliceToken, '/dm/keys/setup', 'B');
  assert.equal(again.status, 409);
  currentAnswer = answerBefore;

  const own = await call('GET', '/dm/keys/material', aliceToken);
  assert.equal(own.data.proved, true);
  assert.equal(own.data.wrapped_private_key, b64('a', 120));

  const other = await call('GET', '/dm/keys/material', aliceSecondToken);
  assert.equal(other.data.configured, true);
  assert.equal(other.data.proved, false);
  assert.equal(other.data.wrapped_private_key, null);
  assert.equal(other.data.version, 1);
});

test('チャレンジの正解で証明でき、使った正解は使い回せない', async () => {
  const answer = currentAnswer;
  const challenge = await call('GET', '/dm/keys/challenge', aliceSecondToken);
  assert.equal(challenge.status, 200);
  assert.equal(challenge.data.challenge, b64('a', 80));

  const wrong = await call('POST', '/dm/keys/prove', aliceSecondToken, { answer: wrongAnswer() });
  assert.equal(wrong.status, 403);
  assert.equal(wrong.data.locked, false);

  const proved = await call('POST', '/dm/keys/prove', aliceSecondToken, { answer });
  assert.equal(proved.status, 200);
  assert.equal(proved.data.version, 1);
  assert.ok(proved.data.answer);
  assert.notEqual(proved.data.answer, answer);

  // 差し替え前でも使った正解は受け付けない
  const sessions = new SessionManager({ dbAdapter: db });
  const thirdToken = (await sessions.createSession(aliceId, {})).token;
  const reuse = await call('POST', '/dm/keys/prove', thirdToken, { answer });
  assert.equal(reuse.status, 409);
  const duringRotation = await call('GET', '/dm/keys/challenge', thirdToken);
  assert.equal(duringRotation.status, 409);

  const rotated = await call('POST', '/dm/keys/challenge', aliceSecondToken, { challenge: b64('r', 80) });
  assert.equal(rotated.status, 200);
  currentAnswer = proved.data.answer;

  const materialAfter = await call('GET', '/dm/keys/material', aliceSecondToken);
  assert.equal(materialAfter.data.proved, true);
  assert.equal(materialAfter.data.wrapped_private_key, b64('a', 120));

  // 新しい正解で次の証明ができる
  const provedAgain = await prove(thirdToken, currentAnswer);
  assert.equal(provedAgain.status, 200);
});

test('10回間違えるとそのセッションはロックされ、コード変更で解除される', async () => {
  const sessions = new SessionManager({ dbAdapter: db });
  const lockedToken = (await sessions.createSession(aliceId, {})).token;
  for (let i = 0; i < 10; i += 1) {
    const wrong = await prove(lockedToken, wrongAnswer());
    assert.equal(wrong.status, 403);
    assert.equal(wrong.data.locked, i === 9);
  }
  const lockedChallenge = await call('GET', '/dm/keys/challenge', lockedToken);
  assert.equal(lockedChallenge.status, 403);
  assert.equal(lockedChallenge.data.locked, true);

  // 証明済み端末で変更すると版が進み、ロックが解け、他セッションは再証明が必要になる
  const changed = await saveMaterial(aliceToken, '/dm/keys/change', 'C', { public_key: undefined });
  assert.equal(changed.status, 200);
  assert.equal(changed.data.version, 2);

  const otherAfterChange = await call('GET', '/dm/keys/material', aliceSecondToken);
  assert.equal(otherAfterChange.data.proved, false);
  assert.equal(otherAfterChange.data.wrapped_private_key, null);
  assert.equal(otherAfterChange.data.public_key, b64('A', 100));

  const proved = await prove(lockedToken, currentAnswer);
  assert.equal(proved.status, 200);
  assert.equal(proved.data.version, 2);
});

test('アカウント全体でも失敗を数え、セッションを替えても試行を稼げない', async () => {
  const sessions = new SessionManager({ dbAdapter: db });
  for (let i = 0; i < 30; i += 1) {
    const token = (await sessions.createSession(aliceId, {})).token;
    const wrong = await prove(token, wrongAnswer());
    assert.equal(wrong.status, 403);
    assert.equal(wrong.data.locked, i === 29);
  }
  const freshToken = (await sessions.createSession(aliceId, {})).token;
  const lockedChallenge = await call('GET', '/dm/keys/challenge', freshToken);
  assert.equal(lockedChallenge.status, 403);
  assert.equal(lockedChallenge.data.locked, true);

  const changed = await saveMaterial(aliceToken, '/dm/keys/change', 'D', { public_key: undefined });
  assert.equal(changed.status, 200);
  const proved = await prove(freshToken, currentAnswer);
  assert.equal(proved.status, 200);
});

test('Botトークンでは設定系に触れず、未証明では包んだ秘密鍵を受け取れない', async () => {
  for (const [method, path, body] of [
    ['POST', '/dm/keys/challenge/answer', {}],
    ['POST', '/dm/keys/setup', material('Z')],
    ['POST', '/dm/keys/change', material('Z')],
    ['POST', '/dm/keys/reset', material('Z')],
    ['POST', '/dm/keys', { public_key: b64('Z', 100) }],
  ]) {
    const res = await call(method, path, botToken, body);
    assert.equal(res.status, 403, `${method} ${path}`);
  }
  const own = await call('GET', '/dm/keys/material', botToken);
  assert.equal(own.status, 200);
  assert.equal(own.data.configured, true);
  assert.equal(own.data.proved, false);
  assert.equal(own.data.wrapped_private_key, null);
  assert.equal(own.data.salt, null);
  const challenge = await call('GET', '/dm/keys/challenge', botToken);
  assert.equal(challenge.status, 200);
  assert.ok(challenge.data.challenge);
});

test('リセットで鍵が置き換わり、版が進む', async () => {
  const reset = await saveMaterial(aliceToken, '/dm/keys/reset', 'E');
  assert.equal(reset.status, 200);
  const own = await call('GET', '/dm/keys/material', aliceToken);
  assert.equal(own.data.proved, true);
  assert.equal(own.data.public_key, b64('E', 100));
  assert.equal(own.data.wrapped_private_key, b64('e', 120));
  assert.equal(own.data.version, reset.data.version);
});

test('会話鍵は版ごとに保存され、加入者への過去版の追加と回転ができる', async () => {
  const dm = await db.createGroupDm({
    hostId: aliceId,
    member: [aliceId, bobId],
    accepted: [aliceId, bobId],
    title: 'keys',
  });
  const entry = (userId, seed, recipientSeed) => ({
    user_id: userId,
    wrapped_key: b64(seed.toLowerCase(), 80),
    wrapper_public_key: b64(seed, 100),
    recipient_public_key: b64(recipientSeed, 100),
  });

  // Bob もキーコードを設定してから会話鍵を扱う
  const answerBeforeBob = currentAnswer;
  const bobSetup = await saveMaterial(bobToken, '/dm/keys/setup', 'B');
  assert.equal(bobSetup.status, 200);
  currentAnswer = answerBeforeBob;

  const created = await call('POST', `/dm/${dm.id}/keys`, aliceToken, {
    version: 1,
    entries: [entry(aliceId, 'A', 'E'), entry(bobId, 'A', 'B')],
  });
  assert.equal(created.status, 200);
  assert.equal(created.data.created, true);
  assert.equal(created.data.current_version, 1);

  // 同じ版を別の鍵で作り直そうとしても確保できない
  const race = await call('POST', `/dm/${dm.id}/keys`, bobToken, {
    version: 2,
    entries: [entry(aliceId, 'B', 'E'), entry(bobId, 'B', 'B')],
  });
  assert.equal(race.data.created, true);
  const raceLoser = await call('POST', `/dm/${dm.id}/keys`, aliceToken, {
    version: 2,
    entries: [entry(aliceId, 'C', 'E'), entry(bobId, 'C', 'B')],
  });
  assert.equal(raceLoser.data.created, false);

  // Carol が加入し、過去の版も含めて包んだ分を追加できる
  const carolToken = (await new SessionManager({ dbAdapter: db }).createSession(carolId, {})).token;
  const answerBeforeCarol = currentAnswer;
  const carolSetup = await saveMaterial(carolToken, '/dm/keys/setup', 'C');
  assert.equal(carolSetup.status, 200);
  currentAnswer = answerBeforeCarol;
  const stored = await db.getGroupDm(dm.id);
  await db.updateGroupDm(dm.id, { member: [aliceId, bobId, carolId], accepted: [aliceId, bobId, carolId] });
  assert.ok(stored);
  for (const version of [1, 2]) {
    const backfill = await call('POST', `/dm/${dm.id}/keys`, aliceToken, {
      version,
      entries: [entry(carolId, 'A', 'C')],
    });
    assert.equal(backfill.status, 200);
    assert.equal(backfill.data.created, true);
  }
  const state = await call('GET', `/dm/${dm.id}/keys`, aliceToken);
  assert.equal(state.data.current_version, 2);
  assert.deepEqual(
    state.data.versions.map((v) => [v.version, v.members.length]),
    [[1, 3], [2, 3]],
  );

  // 現在の版で暗号化したメッセージだけ送れる
  const sent = await call('POST', `/dm/${dm.id}/messages`, aliceToken, {
    message: { type: 'user', content: '', e2e: { v: 2, kv: 2, iv: b64('i', 16), data: b64('d', 100) } },
  });
  assert.equal(sent.status, 201);
  const stale = await call('POST', `/dm/${dm.id}/messages`, aliceToken, {
    message: { type: 'user', content: '', e2e: { v: 2, kv: 1, iv: b64('i', 16), data: b64('d', 100) } },
  });
  assert.equal(stale.status, 400);

  // 証明していないセッションはメッセージAPIと会話鍵を使えない
  const sessions = new SessionManager({ dbAdapter: db });
  const unprovedToken = (await sessions.createSession(aliceId, {})).token;
  const gated = await call('GET', `/dm/${dm.id}`, unprovedToken);
  assert.equal(gated.status, 403);
  assert.equal(gated.data.code, 'dm-key-proof-required');
  const gatedSend = await call('POST', `/dm/${dm.id}/messages`, unprovedToken, {
    message: { type: 'user', content: 'hello' },
  });
  assert.equal(gatedSend.status, 403);
  const gatedKeys = await call('GET', `/dm/${dm.id}/keys`, unprovedToken);
  assert.equal(gatedKeys.status, 403);

  // 未証明のBotトークンはメッセージAPIを使えない
  const botSent = await call('POST', `/dm/${dm.id}/messages`, botToken, {
    message: { type: 'user', content: 'bot hello' },
  });
  assert.equal(botSent.status, 403);
  assert.equal(botSent.data.code, 'dm-key-proof-required');

  // メンバーでないユーザーは会話鍵に触れない
  const outsider = await db.createUser({ scid: 'outsider_user', name: 'Out', auth_provider: 'scratch' });
  const outsiderToken = (await new SessionManager({ dbAdapter: db }).createSession(outsider.id, {})).token;
  const answerBeforeOutsider = currentAnswer;
  const outsiderSetup = await saveMaterial(outsiderToken, '/dm/keys/setup', 'O');
  assert.equal(outsiderSetup.status, 200);
  currentAnswer = answerBeforeOutsider;
  const denied = await call('GET', `/dm/${dm.id}/keys`, outsiderToken);
  assert.equal(denied.status, 404);
});

test('暗号化添付は .nye 参照と鍵の版だけを保存し、平文添付との混在を受け付けない', async () => {
  const dm = await db.createGroupDm({
    hostId: aliceId,
    member: [aliceId, bobId],
    accepted: [aliceId, bobId],
    title: 'encrypted-attachments',
  });
  const entry = (userId, recipientSeed) => ({
    user_id: userId,
    wrapped_key: b64('w', 80),
    wrapper_public_key: b64('W', 100),
    recipient_public_key: b64(recipientSeed, 100),
  });
  const created = await call('POST', `/dm/${dm.id}/keys`, aliceToken, {
    version: 1,
    entries: [entry(aliceId, 'E'), entry(bobId, 'B')],
  });
  assert.equal(created.status, 200);

  const e2e = { v: 2, kv: 1, iv: b64('i', 16), data: b64('d', 100) };
  const containerKey = `attachments/${aliceId}/0123456789abcdef0123456789abcdef--n-YWJj.nye`;
  const sent = await call('POST', `/dm/${dm.id}/messages`, aliceToken, {
    message: {
      type: 'user',
      content: '',
      e2e,
      attachments: [{
        id: containerKey,
        name: 'secret-name.txt',
        type: 'file',
        e2e: { v: 1, kv: 1 },
      }],
    },
  });
  assert.equal(sent.status, 201);
  assert.deepEqual(sent.data.message.attachments, [
    { id: containerKey, e2e: { v: 1, kv: 1 } },
  ]);
  assert.ok(!JSON.stringify(sent.data.message).includes('secret-name'));

  const plainMixed = await call('POST', `/dm/${dm.id}/messages`, aliceToken, {
    message: {
      type: 'user',
      content: '',
      e2e,
      attachments: [{ id: `attachments/${aliceId}/plain.txt`, name: 'plain.txt', type: 'file' }],
    },
  });
  assert.equal(plainMixed.status, 400);

  const wrongVersion = await call('POST', `/dm/${dm.id}/messages`, aliceToken, {
    message: {
      type: 'user',
      content: '',
      e2e,
      attachments: [{ id: containerKey, e2e: { v: 1, kv: 2 } }],
    },
  });
  assert.equal(wrongVersion.status, 400);

  const notContainer = await call('POST', `/dm/${dm.id}/messages`, aliceToken, {
    message: {
      type: 'user',
      content: '',
      e2e,
      attachments: [{ id: `attachments/${aliceId}/plain.txt`, e2e: { v: 1, kv: 1 } }],
    },
  });
  assert.equal(notContainer.status, 400);

  const withoutE2eBody = await call('POST', `/dm/${dm.id}/messages`, aliceToken, {
    message: {
      type: 'user',
      content: '',
      attachments: [{ id: containerKey, e2e: { v: 1, kv: 1 } }],
    },
  });
  assert.equal(withoutE2eBody.status, 400);
});

test('全メンバーが公開鍵を持つ会話では平文送信を受け付けない', async () => {
  // Alice と Bob は設定済み。会話鍵の配布前でも平文は通らない
  const dm = await db.createGroupDm({
    hostId: aliceId,
    member: [aliceId, bobId],
    accepted: [aliceId, bobId],
    title: 'no-plaintext',
  });
  const plain = await call('POST', `/dm/${dm.id}/messages`, aliceToken, {
    message: { type: 'user', content: 'hello' },
  });
  assert.equal(plain.status, 400);
  assert.equal(plain.data.error, 'dm-e2e-required');

  // 未証明のBotトークンはゲートで弾かれる
  const botPlain = await call('POST', `/dm/${dm.id}/messages`, botToken, {
    message: { type: 'user', content: 'bot hello' },
  });
  assert.equal(botPlain.status, 403);
  assert.equal(botPlain.data.code, 'dm-key-proof-required');

  // 未設定のメンバーがいる会話では平文を送れる
  const mixedUser = await db.createUser({ scid: 'mixed_user', name: 'Mixed', auth_provider: 'scratch' });
  const mixedDm = await db.createGroupDm({
    hostId: aliceId,
    member: [aliceId, mixedUser.id],
    accepted: [aliceId, mixedUser.id],
    title: 'mixed-plaintext',
  });
  const mixedPlain = await call('POST', `/dm/${mixedDm.id}/messages`, aliceToken, {
    message: { type: 'user', content: 'hello carol' },
  });
  assert.equal(mixedPlain.status, 201);

  // 無効時は従来どおり通る
  config.dm.e2eEnabled = false;
  try {
    const disabledPlain = await call('POST', `/dm/${dm.id}/messages`, aliceToken, {
      message: { type: 'user', content: 'hello while disabled' },
    });
    assert.equal(disabledPlain.status, 201);
  } finally {
    config.dm.e2eEnabled = true;
  }
});

test('証明していないセッションは履歴の取得と会話の操作を使えず、一覧の最新本文も見えない', async () => {
  const secret = 'plain-secret-for-gate-test';
  const dm = await db.createGroupDm({
    hostId: bobId,
    member: [bobId, aliceId],
    accepted: [bobId, aliceId],
    title: 'gate',
  });
  await db.appendToGroupDm(dm.id, {
    id: 'gate-m1', type: 'user', userid: bobId, content: secret, created_at: new Date().toISOString(),
  }, bobId);
  const pending = await db.createGroupDm({
    hostId: bobId,
    member: [bobId, aliceId],
    accepted: [bobId],
    title: 'gate-pending',
  });
  await db.appendToGroupDm(pending.id, {
    id: 'gate-m2', type: 'user', userid: bobId, content: secret, created_at: new Date().toISOString(),
  }, bobId);
  const hosted = await db.createGroupDm({
    hostId: aliceId,
    member: [aliceId, bobId],
    accepted: [aliceId, bobId],
    title: 'gate-hosted',
  });

  const sessions = new SessionManager({ dbAdapter: db });
  const unprovedToken = (await sessions.createSession(aliceId, {})).token;
  for (const [method, path, body] of [
    ['GET', `/dm/find?user_id=${bobId}`, undefined],
    ['PUT', `/dm/${dm.id}`, {}],
    ['POST', '/dm', { member: [aliceId, bobId] }],
    ['POST', `/dm/${pending.id}/accept`, {}],
    ['POST', `/dm/${dm.id}/read`, {}],
    ['POST', `/dm/${dm.id}/leave`, {}],
    ['DELETE', `/dm/${hosted.id}`, undefined],
    ['POST', '/dm/keys', { public_key: b64('X', 100) }],
  ]) {
    const res = await call(method, path, unprovedToken, body);
    assert.equal(res.status, 403, `${method} ${path}`);
    assert.equal(res.data.code, 'dm-key-proof-required', `${method} ${path}`);
    assert.ok(!JSON.stringify(res.data).includes(secret), `${method} ${path}`);
  }
  // 公開鍵は上書きされていない
  const keysAfter = await call('GET', `/dm/keys?user_ids=${aliceId}`, bobToken);
  assert.equal(keysAfter.data.keys[String(aliceId)], b64('E', 100));

  const list = await call('GET', '/dm', unprovedToken);
  assert.equal(list.status, 200);
  assert.ok(!JSON.stringify(list.data).includes(secret));
  const listed = list.data.dm.find((entry) => String(entry.id) === String(dm.id));
  assert.equal(listed.latest_message.content, '');

  // 証明済みセッションは従来どおり使える。未証明のBotは本文を見られない
  const provedList = await call('GET', '/dm', aliceToken);
  assert.ok(JSON.stringify(provedList.data).includes(secret));
  const botList = await call('GET', '/dm', botToken);
  assert.equal(botList.status, 200);
  assert.ok(!JSON.stringify(botList.data).includes(secret));
  const botCreate = await call('POST', '/dm', botToken, { member: [aliceId, bobId] });
  assert.equal(botCreate.status, 403);
  assert.equal(botCreate.data.code, 'dm-key-proof-required');

  // 設定済みで証明済みのセッションは公開鍵を登録できる
  const bobKeys = await call('POST', '/dm/keys', bobToken, { public_key: b64('B', 100) });
  assert.equal(bobKeys.status, 200);
});

test('キーコード未設定のセッションはメッセージAPIを使えず、設定すると解放される', async () => {
  const dave = await db.createUser({ scid: 'dave_user', name: 'Dave', auth_provider: 'scratch' });
  const sessions = new SessionManager({ dbAdapter: db });
  const daveToken = (await sessions.createSession(dave.id, {})).token;
  const secret = 'plain-secret-for-unconfigured-test';
  const dm = await db.createGroupDm({
    hostId: aliceId,
    member: [aliceId, dave.id],
    accepted: [aliceId, dave.id],
    title: 'unconfigured',
  });
  await db.appendToGroupDm(dm.id, {
    id: 'unconfigured-m1', type: 'user', userid: aliceId, content: secret, created_at: new Date().toISOString(),
  }, aliceId);

  for (const [method, path, body] of [
    ['GET', `/dm/${dm.id}`, undefined],
    ['POST', `/dm/${dm.id}/messages`, { message: { type: 'user', content: 'hello' } }],
    ['POST', '/dm', { member: [dave.id, aliceId] }],
    ['GET', `/dm/find?user_id=${aliceId}`, undefined],
    ['POST', `/dm/${dm.id}/read`, {}],
    ['GET', `/dm/${dm.id}/keys`, undefined],
    ['POST', '/dm/keys', { public_key: b64('X', 100) }],
  ]) {
    const res = await call(method, path, daveToken, body);
    assert.equal(res.status, 403, `${method} ${path}`);
    assert.equal(res.data.code, 'dm-key-proof-required', `${method} ${path}`);
    assert.ok(!JSON.stringify(res.data).includes(secret), `${method} ${path}`);
  }

  // 一覧はメタデータだけ返り、最新本文は見えない
  const list = await call('GET', '/dm', daveToken);
  assert.equal(list.status, 200);
  assert.ok(!JSON.stringify(list.data).includes(secret));
  const listed = list.data.dm.find((entry) => String(entry.id) === String(dm.id));
  assert.equal(listed.latest_message.content, '');

  // 設定の受け口は通る。設定したセッションはそのまま解放される
  const answerBeforeDave = currentAnswer;
  const setup = await saveMaterial(daveToken, '/dm/keys/setup', 'D');
  assert.equal(setup.status, 200);
  const daveAnswer = currentAnswer;
  currentAnswer = answerBeforeDave;

  const detail = await call('GET', `/dm/${dm.id}`, daveToken);
  assert.equal(detail.status, 200);
  assert.ok(JSON.stringify(detail.data).includes(secret));
  // ゲートは解放される。両者とも設定済みなので平文送信は暗号化必須で弾かれる
  const sent = await call('POST', `/dm/${dm.id}/messages`, daveToken, {
    message: { type: 'user', content: 'hello after setup' },
  });
  assert.equal(sent.status, 400);
  assert.equal(sent.data.error, 'dm-e2e-required');
  const provedList = await call('GET', '/dm', daveToken);
  assert.ok(JSON.stringify(provedList.data).includes(secret));

  // 別セッションは未確認の間ブロックされ、証明で解放される
  const daveSecondToken = (await sessions.createSession(dave.id, {})).token;
  const gated = await call('GET', `/dm/${dm.id}`, daveSecondToken);
  assert.equal(gated.status, 403);
  assert.equal(gated.data.code, 'dm-key-proof-required');
  const proved = await prove(daveSecondToken, daveAnswer);
  assert.equal(proved.status, 200);
  currentAnswer = answerBeforeDave;
  const afterProve = await call('GET', `/dm/${dm.id}`, daveSecondToken);
  assert.equal(afterProve.status, 200);

  // 設定済みアカウントの未証明Botトークンは弾かれる
  const botDetail = await call('GET', `/dm/${dm.id}`, botToken);
  assert.equal(botDetail.status, 403);
  assert.equal(botDetail.data.code, 'dm-key-proof-required');

  // 無効化中は未設定でも従来どおり通る
  const erin = await db.createUser({ scid: 'erin_user', name: 'Erin', auth_provider: 'scratch' });
  const erinToken = (await sessions.createSession(erin.id, {})).token;
  const erinDm = await db.createGroupDm({
    hostId: aliceId,
    member: [aliceId, erin.id],
    accepted: [aliceId, erin.id],
    title: 'disabled',
  });
  config.dm.e2eEnabled = false;
  try {
    const disabledDetail = await call('GET', `/dm/${erinDm.id}`, erinToken);
    assert.equal(disabledDetail.status, 200);
    const disabledSend = await call('POST', `/dm/${erinDm.id}/messages`, erinToken, {
      message: { type: 'user', content: 'hello while disabled' },
    });
    assert.equal(disabledSend.status, 201);
  } finally {
    config.dm.e2eEnabled = true;
  }
  const gatedAgain = await call('GET', `/dm/${erinDm.id}`, erinToken);
  assert.equal(gatedAgain.status, 403);
});

test('公開鍵一覧は重複を除き、件数に上限がある', async () => {
  const deduped = await call('GET', `/dm/keys?user_ids=${aliceId},${aliceId},${bobId}`, aliceToken);
  assert.equal(deduped.status, 200);
  assert.deepEqual(Object.keys(deduped.data.keys).sort(), [String(aliceId), String(bobId)].sort());

  const many = Array.from({ length: 1001 }, (_, i) => i).join(',');
  const tooMany = await call('GET', `/dm/keys?user_ids=${many}`, aliceToken);
  assert.equal(tooMany.status, 400);
});

test('キーコード設定は反復数の下限未満を受け付けず、保存済みの低い反復数でも証明できる', async () => {
  const dave = await db.createUser({ scid: 'dave_user', name: 'Dave', auth_provider: 'scratch' });
  const daveToken = (await new SessionManager({ dbAdapter: db }).createSession(dave.id, {})).token;
  await call('POST', '/dm/keys/challenge/answer', daveToken, {});
  const low = await call('POST', '/dm/keys/setup', daveToken, {
    ...material('F'),
    kdf_params: { algorithm: 'PBKDF2-HMAC-SHA256', iterations: 100000 },
  });
  assert.equal(low.status, 400);
  const setup = await call('POST', '/dm/keys/setup', daveToken, {
    ...material('F'),
    kdf_params: { algorithm: 'PBKDF2-HMAC-SHA256', iterations: 1000000 },
  });
  assert.equal(setup.status, 200);

  const erin = await db.createUser({ scid: 'erin_user', name: 'Erin', auth_provider: 'scratch' });
  const erinToken = (await new SessionManager({ dbAdapter: db }).createSession(erin.id, {})).token;
  const answer = crypto.randomBytes(32).toString('base64url');
  await db.setDmKeyMaterial(erin.id, {
    publicKey: b64('G', 100),
    wrappedPrivateKey: b64('g', 120),
    salt: b64('s', 22),
    challenge: b64('g', 80),
    verifier: crypto.createHash('sha256').update(Buffer.from(answer, 'base64url')).digest('base64url'),
    kdfParams: { algorithm: 'PBKDF2-HMAC-SHA256', iterations: 100000 },
  });
  const proved = await call('POST', '/dm/keys/prove', erinToken, { answer });
  assert.equal(proved.status, 200);
});

test('同じ正解の証明を並行に送っても成功するのは1つだけ', async () => {
  const sessions = new SessionManager({ dbAdapter: db });
  const tokenA = (await sessions.createSession(aliceId, {})).token;
  const tokenB = (await sessions.createSession(aliceId, {})).token;
  // 正解の差し替えに遅延を入れ、並行実行の競合を確実に起こす
  const originalUpdate = db.updateDmKeyChallenge.bind(db);
  db.updateDmKeyChallenge = async (...args) => {
    await new Promise((resolve) => setTimeout(resolve, 50));
    return originalUpdate(...args);
  };
  let results;
  try {
    results = await Promise.all([
      call('POST', '/dm/keys/prove', tokenA, { answer: currentAnswer }),
      call('POST', '/dm/keys/prove', tokenB, { answer: currentAnswer }),
    ]);
  } finally {
    db.updateDmKeyChallenge = originalUpdate;
  }
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  const winnerIndex = results.findIndex((r) => r.status === 200);
  const winnerToken = winnerIndex === 0 ? tokenA : tokenB;
  currentAnswer = results[winnerIndex].data.answer;
  const rotated = await call('POST', '/dm/keys/challenge', winnerToken, { challenge: b64('r', 80) });
  assert.equal(rotated.status, 200);
});

test('証明状態と現在の会話鍵だけの取得が従来の取得と一致する', async () => {
  const fresh = new InMemoryAdapter();
  assert.deepEqual(await fresh.getDmKeyProofState(1, 'hash'), {
    configured: false, version: 0, proved_version: 0,
  });
  assert.deepEqual(await fresh.getDmConversationKeyCurrent('none'), {
    current_version: 0, member_ids: [],
  });
  await fresh.setDmKeyMaterial(1, {
    publicKey: b64('P', 100), wrappedPrivateKey: b64('w', 120), salt: b64('s', 22),
    challenge: b64('c', 80), verifier: b64('v', 43),
    kdfParams: { algorithm: 'PBKDF2-HMAC-SHA256', iterations: 1200000 },
  });
  await fresh.markDmProved(1, 'hash', 1);
  assert.deepEqual(await fresh.getDmKeyProofState(1, 'hash'), {
    configured: true, version: 1, proved_version: 1,
  });
  assert.deepEqual(await fresh.getDmKeyProofState(1, 'other'), {
    configured: true, version: 1, proved_version: 0,
  });
  const entry = (userId) => ({
    userId, wrappedKey: b64('k', 80), wrapperPublicKey: b64('P', 100),
    recipientPublicKey: b64('R', 100),
  });
  await fresh.setDmConversationKeys('dm-x', 1, [entry(2), entry(1)], { createVersion: true });
  await fresh.setDmConversationKeys('dm-x', 2, [entry(3), entry(1)], { createVersion: true });
  await fresh.setDmConversationKeys('dm-y', 5, [entry(9)], { createVersion: true });
  assert.deepEqual(await fresh.getDmConversationKeyCurrent('dm-x'), {
    current_version: 2, member_ids: [1, 3],
  });
  const state = await fresh.getDmConversationKeyState('dm-x', 1);
  assert.equal(state.current_version, 2);
  assert.deepEqual(
    state.versions.at(-1).members.map((member) => member.user_id).sort((a, b) => a - b),
    [1, 3],
  );
});

test('D1 経路でも受信者の公開鍵が落ちず、軽量取得は旧応答からも組み立てられる', async () => {
  const D1Adapter = require('../adapters/database/d1/D1Adapter');
  const adapter = Object.create(D1Adapter.prototype);
  let written = null;
  adapter._write = async (path, body) => { written = { path, body }; return { created: true }; };
  await adapter.setDmConversationKeys('dm-x', 1, [{
    userId: 2, wrappedKey: b64('k', 80), wrapperPublicKey: b64('P', 100),
    recipientPublicKey: b64('R', 100),
  }], { createVersion: true, createdBy: 1 });
  assert.equal(written.body.entries[0].recipientPublicKey, b64('R', 100));

  adapter._read = async () => ({ wrapped_private_key: b64('w', 120), version: 3 });
  adapter.getDmUnlockState = async () => ({ proved_version: 3 });
  assert.deepEqual(await adapter.getDmKeyProofState(1, 'hash'), {
    configured: true, version: 3, proved_version: 3,
  });
  adapter._read = async () => ({ configured: true, version: 3, proved_version: 2 });
  assert.deepEqual(await adapter.getDmKeyProofState(1, 'hash'), {
    configured: true, version: 3, proved_version: 2,
  });
  adapter._read = async () => ({
    current_version: 2,
    versions: [
      { version: 1, members: [{ user_id: 1 }] },
      { version: 2, members: [{ user_id: 1 }, { user_id: 3 }] },
    ],
    mine: null,
  });
  assert.deepEqual(await adapter.getDmConversationKeyCurrent('dm-x'), {
    current_version: 2, member_ids: [1, 3],
  });
  adapter._read = async () => ({ current_version: 2, member_ids: [1, 3] });
  assert.deepEqual(await adapter.getDmConversationKeyCurrent('dm-x'), {
    current_version: 2, member_ids: [1, 3],
  });
});

test('一覧の最新メッセージは証明済みセッションにだけ暗号化の封筒を渡す', async () => {
  const dm = await db.createGroupDm({
    hostId: aliceId,
    member: [aliceId, bobId],
    accepted: [aliceId, bobId],
    title: 'preview-envelope',
  });
  const envelope = { v: 2, kv: 1, iv: b64('i', 16), data: b64('c', 64) };
  await db.appendToGroupDm(dm.id, {
    id: 'preview-m1', type: 'user', userid: bobId, content: '', e2e: envelope,
    created_at: new Date().toISOString(),
  }, bobId);

  const provedList = await call('GET', '/dm', aliceToken);
  const provedEntry = provedList.data.dm.find((entry) => String(entry.id) === String(dm.id));
  assert.deepEqual(provedEntry.latest_message.e2e, envelope);
  assert.equal(provedEntry.latest_message.content, '');

  const sessions = new SessionManager({ dbAdapter: db });
  const unprovedToken = (await sessions.createSession(aliceId, {})).token;
  const unprovedList = await call('GET', '/dm', unprovedToken);
  const unprovedEntry = unprovedList.data.dm.find((entry) => String(entry.id) === String(dm.id));
  assert.equal(unprovedEntry.latest_message.e2e, true);
  assert.equal(unprovedEntry.latest_message.content, '');
  assert.ok(!JSON.stringify(unprovedList.data).includes(envelope.data));
});

test('Botトークンは証明して鍵素材と会話鍵を使え、失敗ロックはトークンごとに効く', async () => {
  const frank = await db.createUser({ scid: 'frank_user', name: 'Frank', auth_provider: 'scratch' });
  const sessions = new SessionManager({ dbAdapter: db });
  const frankToken = (await sessions.createSession(frank.id, {})).token;
  const frankBot = (await new BotTokenManager({ dbAdapter: db }).createBotToken(frank.id, { name: 'frank-bot' })).token;
  const frankBot2 = (await new BotTokenManager({ dbAdapter: db }).createBotToken(frank.id, { name: 'frank-bot-2' })).token;

  const unconfigured = await call('GET', '/dm/keys/material', frankBot);
  assert.equal(unconfigured.data.configured, false);
  assert.equal(unconfigured.data.proved, false);
  assert.equal(unconfigured.data.wrapped_private_key, null);
  const unconfiguredChallenge = await call('GET', '/dm/keys/challenge', frankBot);
  assert.equal(unconfiguredChallenge.status, 404);

  const issued = await call('POST', '/dm/keys/challenge/answer', frankToken, {});
  assert.equal(issued.status, 200);
  const setup = await call('POST', '/dm/keys/setup', frankToken, material('F'));
  assert.equal(setup.status, 200);
  let answer = issued.data.answer;

  const proveLocal = async (token, current) => {
    const challenge = await call('GET', '/dm/keys/challenge', token);
    assert.equal(challenge.status, 200);
    const proved = await call('POST', '/dm/keys/prove', token, { answer: current });
    assert.equal(proved.status, 200);
    const rotated = await call('POST', '/dm/keys/challenge', token, { challenge: b64('r', 80) });
    assert.equal(rotated.status, 200);
    return proved.data.answer;
  };
  const entry = (userId, seed, recipientSeed) => ({
    user_id: userId,
    wrapped_key: b64(seed.toLowerCase(), 80),
    wrapper_public_key: b64(seed, 100),
    recipient_public_key: b64(recipientSeed, 100),
  });

  const dm = await db.createGroupDm({
    hostId: frank.id,
    member: [frank.id, aliceId],
    accepted: [frank.id, aliceId],
    title: 'bot-keys',
  });
  const created = await call('POST', `/dm/${dm.id}/keys`, aliceToken, {
    version: 1,
    entries: [entry(frank.id, 'A', 'F'), entry(aliceId, 'A', 'E')],
  });
  assert.equal(created.status, 200);

  // 未証明のBotは鍵素材も会話鍵も受け取れない
  const unprovedMaterial = await call('GET', '/dm/keys/material', frankBot);
  assert.equal(unprovedMaterial.data.proved, false);
  assert.equal(unprovedMaterial.data.wrapped_private_key, null);
  for (const [method, path, body] of [
    ['GET', `/dm/${dm.id}/keys`, undefined],
    ['GET', `/dm/${dm.id}/keys/1`, undefined],
    ['POST', `/dm/${dm.id}/keys`, { version: 1, entries: [entry(frank.id, 'F', 'F')] }],
    ['POST', '/dm/keys/challenge', { challenge: b64('r', 80) }],
  ]) {
    const res = await call(method, path, frankBot, body);
    assert.equal(res.status, 403, `${method} ${path}`);
    assert.equal(res.data.code, 'dm-key-proof-required', `${method} ${path}`);
  }
  const dissolve = await call('DELETE', `/dm/${dm.id}`, frankBot);
  assert.equal(dissolve.status, 403);

  // アプリトークンは鍵の受け口すべてで従来どおり弾かれる
  for (const [method, path, body] of [
    ['GET', '/dm/keys/material', undefined],
    ['GET', '/dm/keys/challenge', undefined],
    ['POST', '/dm/keys/prove', { answer: b64('r', 43) }],
    ['POST', '/dm/keys/challenge', { challenge: b64('r', 80) }],
    ['POST', '/dm/keys/challenge/answer', {}],
    ['POST', '/dm/keys/setup', material('Z')],
    ['POST', '/dm/keys/change', material('Z')],
    ['POST', '/dm/keys/reset', material('Z')],
    ['POST', '/dm/keys', { public_key: b64('Z', 100) }],
    ['GET', `/dm/${dm.id}/keys`, undefined],
    ['GET', `/dm/${dm.id}/keys/1`, undefined],
    ['POST', `/dm/${dm.id}/keys`, { version: 1, entries: [entry(aliceId, 'Z', 'E')] }],
  ]) {
    const res = await call(method, path, appToken, body);
    assert.equal(res.status, 403, `${method} ${path}`);
  }

  // 間違えた証明は数えられ、正しい証明で鍵素材と会話鍵が使える
  const wrong = await call('POST', '/dm/keys/prove', frankBot, { answer: wrongAnswer() });
  assert.equal(wrong.status, 403);
  assert.equal(wrong.data.locked, false);
  answer = await proveLocal(frankBot, answer);
  const provedMaterial = await call('GET', '/dm/keys/material', frankBot);
  assert.equal(provedMaterial.data.proved, true);
  assert.equal(provedMaterial.data.wrapped_private_key, b64('f', 120));
  const state = await call('GET', `/dm/${dm.id}/keys`, frankBot);
  assert.equal(state.status, 200);
  assert.equal(state.data.current_version, 1);
  const version1 = await call('GET', `/dm/${dm.id}/keys/1`, frankBot);
  assert.equal(version1.status, 200);
  const rotatedKeys = await call('POST', `/dm/${dm.id}/keys`, frankBot, {
    version: 2,
    entries: [entry(frank.id, 'F', 'F'), entry(aliceId, 'F', 'E')],
  });
  assert.equal(rotatedKeys.status, 200);
  assert.equal(rotatedKeys.data.created, true);
  assert.equal(rotatedKeys.data.current_version, 2);
  await db.updateGroupDm(dm.id, {
    member: [frank.id, aliceId, carolId],
    accepted: [frank.id, aliceId, carolId],
  });
  const backfill = await call('POST', `/dm/${dm.id}/keys`, frankBot, {
    version: 1,
    entries: [entry(carolId, 'F', 'C')],
  });
  assert.equal(backfill.status, 200);
  assert.equal(backfill.data.created, true);

  // 別のBotトークンが10回間違えるとそのトークンだけロックされる
  for (let i = 0; i < 10; i += 1) {
    const res = await call('POST', '/dm/keys/prove', frankBot2, { answer: wrongAnswer() });
    assert.equal(res.status, 403);
    assert.equal(res.data.locked, i === 9);
  }
  const lockedChallenge = await call('GET', '/dm/keys/challenge', frankBot2);
  assert.equal(lockedChallenge.status, 403);
  assert.equal(lockedChallenge.data.locked, true);
  const lockedProve = await call('POST', '/dm/keys/prove', frankBot2, { answer });
  assert.equal(lockedProve.status, 403);
  assert.equal(lockedProve.data.locked, true);
  const stillProved = await call('GET', '/dm/keys/material', frankBot);
  assert.equal(stillProved.data.proved, true);
  assert.equal(stillProved.data.locked, false);
  assert.equal(stillProved.data.wrapped_private_key, b64('f', 120));

  // Botの失敗もアカウント全体に数えられ、30回で全体がロックされる
  for (const name of ['frank-bot-3', 'frank-bot-4']) {
    const extraBot = (await new BotTokenManager({ dbAdapter: db }).createBotToken(frank.id, { name })).token;
    for (let i = 0; i < 10; i += 1) {
      const res = await call('POST', '/dm/keys/prove', extraBot, { answer: wrongAnswer() });
      assert.equal(res.status, 403);
      assert.equal(res.data.locked, i === 9);
    }
  }
  const accountLocked = await call('GET', '/dm/keys/challenge', frankToken);
  assert.equal(accountLocked.status, 403);
  assert.equal(accountLocked.data.locked, true);

  // コード変更で版が進み、ロックが解け、証明済みBotも再証明が必要になる
  const changeIssued = await call('POST', '/dm/keys/challenge/answer', frankToken, {});
  assert.equal(changeIssued.status, 200);
  const changed = await call('POST', '/dm/keys/change', frankToken, { ...material('G'), public_key: undefined });
  assert.equal(changed.status, 200);
  const afterChange = await call('GET', '/dm/keys/material', frankBot);
  assert.equal(afterChange.data.proved, false);
  assert.equal(afterChange.data.wrapped_private_key, null);
  const gatedKeys = await call('GET', `/dm/${dm.id}/keys`, frankBot);
  assert.equal(gatedKeys.status, 403);
  assert.equal(gatedKeys.data.code, 'dm-key-proof-required');
  const sessionMaterial = await call('GET', '/dm/keys/material', frankToken);
  assert.equal(sessionMaterial.data.proved, true);
  assert.equal(sessionMaterial.data.wrapped_private_key, b64('g', 120));

  answer = await proveLocal(frankBot2, changeIssued.data.answer);
  const bot2Material = await call('GET', '/dm/keys/material', frankBot2);
  assert.equal(bot2Material.data.proved, true);
  assert.equal(bot2Material.data.wrapped_private_key, b64('g', 120));
  const bot2Keys = await call('GET', `/dm/${dm.id}/keys`, frankBot2);
  assert.equal(bot2Keys.status, 200);
  assert.equal(bot2Keys.data.current_version, 2);
});
