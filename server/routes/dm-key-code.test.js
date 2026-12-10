'use strict';

// キーコードによる鍵管理と会話鍵の保存・回転・送信検査のテスト。

const assert = require('node:assert/strict');
const { test, before, after } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const BotTokenManager = require('../services/auth/BotTokenManager');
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

test('Botトークンでは鍵素材に触れず、メッセージAPIは証明なしで使える', async () => {
  for (const [method, path, body] of [
    ['GET', '/dm/keys/material', undefined],
    ['GET', '/dm/keys/challenge', undefined],
    ['POST', '/dm/keys/challenge/answer', {}],
    ['POST', '/dm/keys/prove', { answer: b64('r', 43) }],
    ['POST', '/dm/keys/challenge', { challenge: b64('r', 80) }],
    ['POST', '/dm/keys/setup', material('Z')],
    ['POST', '/dm/keys/change', material('Z')],
    ['POST', '/dm/keys/reset', material('Z')],
  ]) {
    const res = await call(method, path, botToken, body);
    assert.equal(res.status, 403, `${method} ${path}`);
  }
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
  const entry = (userId, seed) => ({
    user_id: userId,
    wrapped_key: b64(seed.toLowerCase(), 80),
    wrapper_public_key: b64(seed, 100),
    recipient_public_key: b64('R', 100),
  });

  const created = await call('POST', `/dm/${dm.id}/keys`, aliceToken, {
    version: 1,
    entries: [entry(aliceId, 'A'), entry(bobId, 'A')],
  });
  assert.equal(created.status, 200);
  assert.equal(created.data.created, true);
  assert.equal(created.data.current_version, 1);

  // 同じ版を別の鍵で作り直そうとしても確保できない
  const race = await call('POST', `/dm/${dm.id}/keys`, bobToken, {
    version: 2,
    entries: [entry(aliceId, 'B'), entry(bobId, 'B')],
  });
  assert.equal(race.data.created, true);
  const raceLoser = await call('POST', `/dm/${dm.id}/keys`, aliceToken, {
    version: 2,
    entries: [entry(aliceId, 'C'), entry(bobId, 'C')],
  });
  assert.equal(raceLoser.data.created, false);

  // Carol が加入し、過去の版も含めて包んだ分を追加できる
  const stored = await db.getGroupDm(dm.id);
  await db.updateGroupDm(dm.id, { member: [aliceId, bobId, carolId], accepted: [aliceId, bobId, carolId] });
  assert.ok(stored);
  for (const version of [1, 2]) {
    const backfill = await call('POST', `/dm/${dm.id}/keys`, aliceToken, {
      version,
      entries: [entry(carolId, 'A')],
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

  // Botトークンは証明の対象外で、平文メッセージは送れる
  const botSent = await call('POST', `/dm/${dm.id}/messages`, botToken, {
    message: { type: 'user', content: 'bot hello' },
  });
  assert.equal(botSent.status, 201);

  // メンバーでないユーザーは会話鍵に触れない
  const outsider = await db.createUser({ scid: 'outsider_user', name: 'Out', auth_provider: 'scratch' });
  const outsiderToken = (await new SessionManager({ dbAdapter: db }).createSession(outsider.id, {})).token;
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
  const entry = (userId) => ({
    user_id: userId,
    wrapped_key: b64('w', 80),
    wrapper_public_key: b64('W', 100),
    recipient_public_key: b64('R', 100),
  });
  const created = await call('POST', `/dm/${dm.id}/keys`, aliceToken, {
    version: 1,
    entries: [entry(aliceId), entry(bobId)],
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
