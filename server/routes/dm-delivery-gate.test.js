'use strict';

// DMのリアルタイム配信が、キーコード未設定・未確認のセッションへ
// 平文の本文を届けないことのテスト。

const assert = require('node:assert/strict');
const { test, before, after } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const ConnectionManager = require('../services/realtime/ConnectionManager');
const { deliverDmEvent } = require('../utils/dmDelivery');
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

let server;
let base;
let db;
let realtime;
let aliceId;
let bobId;
let carolId;
let aliceToken;
let bobToken;
let bobSecondToken;
let carolToken;

function fakeSocket() {
  const received = [];
  return {
    readyState: 1,
    bufferedAmount: 0,
    received,
    on() {},
    send(data) { received.push(JSON.parse(data)); },
    close() {},
    terminate() {},
  };
}

const dmMessages = (socket) => socket.received.filter((event) => event.type === 'dm_message');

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
  bobToken = (await sessions.createSession(bobId, {})).token;
  bobSecondToken = (await sessions.createSession(bobId, {})).token;
  carolToken = (await sessions.createSession(carolId, {})).token;

  realtime = new ConnectionManager();
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.locals.realtime = realtime;
  app.use('/dm', dmRouter);
  server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  base = `http://127.0.0.1:${server.address().port}`;

  // Alice と Bob はキーコードを設定済み。設定したセッションだけが証明済みになる。
  for (const [token, seed] of [[aliceToken, 'A'], [bobToken, 'B']]) {
    const issued = await call('POST', '/dm/keys/challenge/answer', token, {});
    assert.equal(issued.status, 200);
    const setup = await call('POST', '/dm/keys/setup', token, material(seed));
    assert.equal(setup.status, 200);
  }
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

test('平文メッセージは証明済みの接続にだけ届く', async () => {
  const dm = await db.createGroupDm({
    hostId: aliceId,
    member: [aliceId, bobId, carolId],
    accepted: [aliceId, bobId, carolId],
    title: 'delivery-gate',
  });
  const bobProvedSocket = fakeSocket();
  const bobUnprovedSocket = fakeSocket();
  const bobBotSocket = fakeSocket();
  const bobProvedBotSocket = fakeSocket();
  const bobAppSocket = fakeSocket();
  const carolSocket = fakeSocket();
  realtime.register(bobId, bobProvedSocket, SessionManager.hashToken(bobToken));
  realtime.register(bobId, bobUnprovedSocket, SessionManager.hashToken(bobSecondToken));
  realtime.register(bobId, bobBotSocket, 'bot:1');
  await db.markDmProved(bobId, `bot:${crypto.createHash('sha256').update('2').digest('hex')}`, 1);
  realtime.register(bobId, bobProvedBotSocket, 'bot:2');
  realtime.register(bobId, bobAppSocket, 'app-auth:1');
  realtime.register(carolId, carolSocket, SessionManager.hashToken(carolToken));

  const sent = await call('POST', `/dm/${dm.id}/messages`, aliceToken, {
    message: { type: 'user', content: '平文の秘密' },
  });
  assert.equal(sent.status, 201);

  assert.equal(dmMessages(bobProvedSocket).length, 1);
  assert.equal(dmMessages(bobProvedSocket)[0].message.content, '平文の秘密');
  assert.equal(dmMessages(bobUnprovedSocket).length, 0);
  assert.equal(dmMessages(carolSocket).length, 0);
  assert.equal(dmMessages(bobBotSocket).length, 0);
  assert.equal(dmMessages(bobProvedBotSocket).length, 1);
  assert.equal(dmMessages(bobAppSocket).length, 0);

  // 編集の配信も同じ判定を通る
  const edited = await call('PATCH', `/dm/${dm.id}/messages/${sent.data.message.id}`, aliceToken, {
    content: '編集後の秘密',
  });
  assert.equal(edited.status, 200);
  const edits = (socket) => socket.received.filter((event) => event.type === 'dm_message_edited');
  assert.equal(edits(bobProvedSocket).length, 1);
  assert.equal(edits(bobUnprovedSocket).length, 0);
  assert.equal(edits(carolSocket).length, 0);
});

test('グループDMは証明済みの全接続への同一イベントを一度だけJSONにする', async () => {
  const manager = new ConnectionManager();
  const recipients = Array.from({ length: 100 }, (_, index) => index + 1);
  const provedSockets = recipients.map((userId) => {
    const socket = fakeSocket();
    manager.register(userId, socket, `proved-${userId}`);
    return socket;
  });
  const unprovedSocket = fakeSocket();
  manager.register(recipients[0], unprovedSocket, 'unproved');
  const adapter = {
    async getDmKeyProofState(userId, key) {
      return { configured: true, version: 1, proved_version: key === `proved-${userId}` ? 1 : 0 };
    },
  };
  const payload = { type: 'dm_message', dm_id: 'group-dm', message: { content: '本文' } };
  let serializations = 0;
  const event = { ...payload, toJSON() { serializations += 1; return payload; } };

  await deliverDmEvent(adapter, manager, recipients, event, payload.message);
  assert.equal(serializations, 1);
  for (const socket of provedSockets) assert.deepEqual(dmMessages(socket), [payload]);
  assert.deepEqual(dmMessages(unprovedSocket), []);
});

test('DMのリアクションと削除を許可された接続に送り、送信者だけに送信リクエストIDを返す', async (t) => {
  const dm = await db.createGroupDm({ hostId: aliceId, member: [aliceId, bobId, carolId], accepted: [aliceId, bobId], title: 'reactions' });
  const sender = fakeSocket(), recipient = fakeSocket(), unproved = fakeSocket(), pending = fakeSocket();
  realtime.register(aliceId, sender, SessionManager.hashToken(aliceToken));
  realtime.register(bobId, recipient, SessionManager.hashToken(bobToken));
  realtime.register(bobId, unproved, SessionManager.hashToken(bobSecondToken));
  realtime.register(carolId, pending, SessionManager.hashToken(carolToken));
  const request_id = crypto.randomUUID();
  const payload = { message: { content: 'message' }, request_id };
  const sent = await call('POST', `/dm/${dm.id}/messages`, aliceToken, payload);
  assert.equal(sent.status, 201);
  assert.equal(sent.data.message.request_id, request_id);
  assert.equal(dmMessages(sender).at(-1).message.request_id, request_id);
  assert.equal(dmMessages(recipient).at(-1).message.request_id, undefined);
  const messageId = sent.data.message.id;
  const replay = await call('POST', `/dm/${dm.id}/messages`, aliceToken, payload);
  assert.equal(replay.data.message.request_id, request_id);
  assert.equal(replay.data.message.id, messageId);
  const path = `/dm/${dm.id}/messages/${messageId}`;
  const react = (token, method = 'POST', emoji = '👍') => call(method, `${path}/reactions`, token, { reaction: emoji, userId: carolId });
  const events = (socket, type) => socket.received.filter(event => event.type === type && event.message_id === messageId);
  assert.equal((await react(bobSecondToken)).status, 403);
  const full = db.getGroupDm;
  db.getGroupDm = () => { throw new Error('Unexpected full history fetch'); };
  try {
    for (let index = 0; index < 2; index++) {
      const added = await react(bobToken);
      assert.equal(added.status, 200);
      assert.deepEqual(added.data.reactions, [{ emoji: '👍', users: [bobId] }]);
      assert.equal(added.data.reaction_version, 1);
    }
  } finally { db.getGroupDm = full; }
  assert.equal(events(sender, 'dm_message_reaction').length, 1);
  assert.equal(events(unproved, 'dm_message_reaction').length, 0);
  assert.equal(events(pending, 'dm_message_reaction').length, 0);
  assert.equal((await react(bobToken, 'POST', 'not emoji')).status, 400);
  const [edited, added] = await Promise.all([call('PATCH', path, aliceToken, { content: 'edited' }), react(aliceToken)]);
  assert.equal(edited.status, 200);
  assert.equal(added.status, 200);
  await db.toggleMute(aliceId, bobId);
  t.after(() => db.toggleMute(aliceId, bobId));
  const history = (await call('GET', `/dm/${dm.id}`, aliceToken)).data.dm[0].post[0];
  assert.equal(history.content, 'edited');
  assert.deepEqual(history.reactions, [{ emoji: '👍', users: [aliceId] }]);
  const removed = await react(bobToken, 'DELETE');
  assert.deepEqual(removed.data.reactions, [{ emoji: '👍', users: [aliceId] }]);
  assert.deepEqual((await react(bobToken, 'DELETE')).data, removed.data);
  assert.equal((await call('DELETE', path, aliceToken)).status, 200);
  assert.equal(events(recipient, 'dm_message_deleted').length, 1);
  assert.equal(events(unproved, 'dm_message_deleted').length, 0);
  assert.equal(events(pending, 'dm_message_deleted').length, 0);
  assert.equal((await react(bobToken)).status, 404);
});

test('D1は対象行だけにリアクションを保存し、同時の本文編集を失わない', async () => {
  const { DatabaseSync } = require('node:sqlite');
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('CREATE TABLE group_dms (id TEXT PRIMARY KEY, member TEXT, unread TEXT, post TEXT, state_version INTEGER DEFAULT 0)');
  const message = { id: 'target', userid: 1, type: 'user', content: 'original' };
  sqlite.prepare('INSERT INTO group_dms (id, member, unread, post) VALUES(?, ?, ?, ?)').run('dm', '[1,2,3]', '{"_accepted":[1,2]}', JSON.stringify([{ id: 'other' }, message]));
  const worker = (await import('../../workers/d1-proxy/src/index.js')).default;
  let editedInFlight = false;
  const env = { AUTH_TOKEN: 'test-token', DB: {
    prepare(sql) {
      const statement = sqlite.prepare(sql);
      return { bind(...args) { return {
        async all() { return { results: statement.all(...args) }; },
        async run() {
          if (!editedInFlight) {
            editedInFlight = true;
            sqlite.prepare("UPDATE group_dms SET post = json_set(post, '$[1].content', 'concurrent edit')").run();
          }
          return { meta: { changes: statement.run(...args).changes } };
        },
      }; } };
    },
  } };
  const workerCall = async (method, query, body, action = 'reaction-target') => (await worker.fetch(new Request(`https://d1.test/group-dms/dm/${action}${query}`, {
    method, headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' }, body: body && JSON.stringify(body),
  }), env, {})).json();
  assert.equal(await workerCall('GET', '?messageId=target&userId=3'), null);
  assert.equal((await workerCall('GET', '?messageId=target&userId=2')).message.content, 'original');
  const update = { messageId: 'target', userId: 2, reaction: '🎉', add: true, expected: { senderId: 1, member: [1,2,3], audience: [1,2] } };
  const added = await workerCall('POST', '', update);
  assert.equal(added.message.content, 'concurrent edit');
  assert.deepEqual(added.message.reactions, [{ emoji: '🎉', users: [2] }]);
  assert.equal((await workerCall('POST', '', update)).changed, false);
  assert.equal(JSON.parse(sqlite.prepare('SELECT post FROM group_dms').get().post)[0].id, 'other');
  const system = { id: 'missed-call', userid: 1, type: 'system', content: '不在着信がありました。' };
  sqlite.prepare('UPDATE group_dms SET post = ?, unread = ?').run(
    JSON.stringify([message, system]), '{"_accepted":[1,2],"2":2}',
  );
  const systemQuery = '?messageId=missed-call&userId=2';
  assert.equal(await workerCall('GET', systemQuery), null);
  assert.deepEqual(await workerCall('POST', '', { ...update, messageId: system.id }), { error: 'not_found' });
  assert.equal(await workerCall('GET', '?messageId=missed-call&userId=3', undefined, 'read-target'), null);
  assert.deepEqual((await workerCall('GET', systemQuery, undefined, 'read-target')).message, system);
  assert.deepEqual(await workerCall('POST', '', { userId: 2, cursor: { messageId: system.id, senderId: 1 } }, 'read'),
    { unread_count: 0, changed: true });
  assert.equal(JSON.parse(sqlite.prepare('SELECT unread FROM group_dms').get().unread)['2'], 0);
  sqlite.close();
});

test('DMの既読位置より後のメッセージは未読のまま残る', async (t) => {
  const enabled = config.dm.e2eEnabled;
  config.dm.e2eEnabled = false;
  t.after(() => { config.dm.e2eEnabled = enabled; });
  const dm = await db.createGroupDm({ hostId: aliceId, member: [aliceId, bobId], accepted: [aliceId, bobId], title: 'cursor' });
  const sender = fakeSocket();
  realtime.register(aliceId, sender, SessionManager.hashToken(aliceToken));
  const ids = [];
  for (const content of ['first', 'second']) {
    const result = await call('POST', `/dm/${dm.id}/messages`, aliceToken, { message: { content } });
    assert.equal(result.status, 201);
    ids.push(result.data.message.id);
  }
  const read = (id) => call('POST', `/dm/${dm.id}/read`, bobToken, { message_id: id });
  assert.equal((await read('missing')).status, 404);
  assert.deepEqual((await read(ids[0])).data, { success: true, unread_count: 1 });
  assert.deepEqual((await read(ids[0])).data, { success: true, unread_count: 1 });
  assert.deepEqual((await read(ids[1])).data, { success: true, unread_count: 0 });
  assert.deepEqual(sender.received.filter(event => event.type === 'dm_read').map(event => event.message_id), ids);
});

test('call system messages can be marked read with or without a cursor', async (t) => {
  const enabled = config.dm.e2eEnabled;
  config.dm.e2eEnabled = false;
  t.after(() => { config.dm.e2eEnabled = enabled; });
  const dm = await db.createGroupDm({
    hostId: aliceId, member: [aliceId, bobId, carolId], accepted: [aliceId, bobId], title: 'call unread',
  });
  const sender = fakeSocket();
  const reader = fakeSocket();
  realtime.register(aliceId, sender, SessionManager.hashToken(aliceToken));
  realtime.register(bobId, reader, SessionManager.hashToken(bobToken));
  const append = (id, type, content) => db.appendToGroupDm(dm.id, {
    id, type, userid: aliceId, content, created_at: new Date().toISOString(),
  }, aliceId);
  const appendCallStart = (id) => append(id, 'system', '通話を開始しました。メッセージ右上の通話ボタンから参加できます。');
  const appendMissedCall = (id) => append(id, 'system', '不在着信がありました。');
  const readPath = `/dm/${dm.id}/read`;
  const unread = async () => (await db.getGroupDmUnreadCounts(bobId)).find(entry => entry.dm_id === dm.id).unread_count;
  const receipts = () => sender.received.filter(event => event.type === 'dm_read').map(event => event.message_id);
  const unreadUpdates = () => reader.received.filter(event => event.type === 'dm_unread_count' && event.dm_id === String(dm.id));

  await append('before-call', 'user', 'hello');
  await appendCallStart('call-start');
  await appendMissedCall('missed-call');
  assert.equal(await unread(), 3);

  for (const id of ['call-start', 'missed-call']) {
    for (const method of ['POST', 'DELETE']) {
      const response = await call(method, `/dm/${dm.id}/messages/${id}/reactions`, bobToken, { reaction: '👍' });
      assert.equal(response.status, 404);
    }
  }
  assert.equal((await call('POST', readPath, carolToken, { message_id: 'missed-call' })).status, 404);
  for (const [id, count] of [['before-call', 2], ['call-start', 1], ['missed-call', 0]]) {
    assert.deepEqual(await call('POST', readPath, bobToken, { message_id: id }), {
      status: 200, data: { success: true, unread_count: count },
    });
  }
  assert.equal(await unread(), 0);
  assert.deepEqual(receipts(), ['before-call', 'call-start', 'missed-call']);
  assert.equal(unreadUpdates().length, 3);

  await appendCallStart('next-call');
  await appendMissedCall('next-missed-call');
  assert.equal(await unread(), 2);
  assert.deepEqual(await call('POST', readPath, bobToken), { status: 200, data: { success: true } });
  assert.equal(await unread(), 0);
  assert.equal(unreadUpdates().length, 4);

  await appendMissedCall('blocked-missed-call');
  await db.toggleBlock(aliceId, bobId);
  t.after(() => db.toggleBlock(aliceId, bobId));
  assert.equal(await unread(), 1);
  const receiptCount = receipts().length;
  assert.deepEqual(await call('POST', readPath, bobToken, { message_id: 'blocked-missed-call' }), {
    status: 200, data: { success: true, unread_count: 0 },
  });
  assert.equal(await unread(), 0);
  assert.equal(receipts().length, receiptCount);
  assert.equal(unreadUpdates().length, 5);
  assert.equal(unreadUpdates().at(-1).unread_count, 0);
});

test('暗号化メッセージは未確認セッションにもそのまま届く', async () => {
  const dm = await db.createGroupDm({
    hostId: aliceId,
    member: [aliceId, bobId],
    accepted: [aliceId, bobId],
    title: 'delivery-gate-e2e',
  });
  const entry = (userId, seed) => ({
    user_id: userId,
    wrapped_key: b64('w', 80),
    wrapper_public_key: b64('W', 100),
    recipient_public_key: b64(seed, 100),
  });
  const created = await call('POST', `/dm/${dm.id}/keys`, aliceToken, {
    version: 1,
    entries: [entry(aliceId, 'A'), entry(bobId, 'B')],
  });
  assert.equal(created.status, 200);

  const bobUnprovedSocket = fakeSocket();
  realtime.register(bobId, bobUnprovedSocket, SessionManager.hashToken(bobSecondToken));

  const sent = await call('POST', `/dm/${dm.id}/messages`, aliceToken, {
    message: {
      type: 'user',
      content: '',
      e2e: { v: 2, kv: 1, iv: b64('i', 16), data: b64('d', 100) },
    },
  });
  assert.equal(sent.status, 201);
  assert.equal(dmMessages(bobUnprovedSocket).length, 1);
  assert.equal(dmMessages(bobUnprovedSocket)[0].message.content, '');
  assert.ok(dmMessages(bobUnprovedSocket)[0].message.e2e);
});

test('暗号化が無効な間は平文も全セッションに届く', async () => {
  const dm = await db.createGroupDm({
    hostId: aliceId,
    member: [aliceId, carolId],
    accepted: [aliceId, carolId],
    title: 'delivery-gate-disabled',
  });
  const carolSocket = fakeSocket();
  realtime.register(carolId, carolSocket, SessionManager.hashToken(carolToken));

  config.dm.e2eEnabled = false;
  try {
    const sent = await call('POST', `/dm/${dm.id}/messages`, aliceToken, {
      message: { type: 'user', content: '無効時の平文' },
    });
    assert.equal(sent.status, 201);
  } finally {
    config.dm.e2eEnabled = true;
  }
  assert.equal(dmMessages(carolSocket).length, 1);
  assert.equal(dmMessages(carolSocket)[0].message.content, '無効時の平文');
});

test('typing event is ephemeral, checks accepted members and sends only to interactive sessions', async (t) => {
  const { randomUUID } = require('node:crypto');
  const before = config.dm.e2eEnabled;
  config.dm.e2eEnabled = false;
  t.after(() => { config.dm.e2eEnabled = before; });
  const additionalMember = await db.createUser({ name: 'typing-member' });
  const additionalToken = (await new SessionManager({ dbAdapter: db }).createSession(additionalMember.id, {})).token;
  const dm = await db.createGroupDm({
    hostId: aliceId, member: [aliceId, bobId, carolId, additionalMember.id],
    accepted: [aliceId, bobId, additionalMember.id], title: 'typing-fixture',
  });
  const alice = fakeSocket(), bob = fakeSocket(), bobBot = fakeSocket(), pending = fakeSocket(), additional = fakeSocket();
  realtime.register(aliceId, alice, SessionManager.hashToken(aliceToken));
  realtime.register(bobId, bob, SessionManager.hashToken(bobToken));
  realtime.register(bobId, bobBot, 'bot:typing-fixture');
  realtime.register(carolId, pending, SessionManager.hashToken(carolToken));
  realtime.register(additionalMember.id, additional, SessionManager.hashToken(additionalToken));
  const stream_id = randomUUID();
  const path = `/dm/${dm.id}/typing`;
  const events = socket => socket.received.filter(event => event.type === 'dm_typing');
  const beforeMessages = (await db.getGroupDm(dm.id)).post;
  let serializations = 0;
  const stringify = JSON.stringify;
  t.mock.method(JSON, 'stringify', (value, ...args) => {
    if (value?.type === 'dm_typing') serializations += 1;
    return stringify(value, ...args);
  });
  assert.equal((await call('POST', path, carolToken, { active: true, stream_id, seq: 1, preview: 'pending fixture' })).status, 403);
  assert.equal((await call('POST', path, aliceToken, { active: true, stream_id, seq: 2, preview: 'not yet sent' })).status, 204);
  assert.equal(events(bob)[0].preview, 'not yet sent');
  assert.equal(events(bob)[0].user_id, aliceId);
  for (const socket of [alice, bobBot, pending]) assert.equal(events(socket).length, 0);
  assert.equal((await call('POST', path, aliceToken, { active: false, stream_id, seq: 3, preview: 'must be dropped' })).status, 204);
  assert.equal(events(bob)[1].active, false);
  assert.equal(events(bob)[1].preview, undefined);
  assert.deepEqual(events(additional), events(bob));
  assert.equal(serializations, 2);
  assert.deepEqual((await db.getGroupDm(dm.id)).post, beforeMessages);
});

test('typing in encrypted rooms never forwards plaintext, and a verified encrypted envelope is relayed', async () => {
  const dm = await db.createGroupDm({ hostId: aliceId, member: [aliceId, bobId], accepted: [aliceId, bobId], title: 'sealed-live-typing' });
  const entry = (userId, seed) => ({
    user_id: userId, wrapped_key: b64('w', 80), wrapper_public_key: b64('W', 100), recipient_public_key: b64(seed, 100),
  });
  assert.equal((await call('POST', `/dm/${dm.id}/keys`, aliceToken, { version: 1, entries: [entry(aliceId, 'A'), entry(bobId, 'B')] })).status, 200);
  const bob = fakeSocket(), unproved = fakeSocket();
  realtime.register(bobId, bob, SessionManager.hashToken(bobToken));
  realtime.register(bobId, unproved, SessionManager.hashToken(bobSecondToken));
  const stream_id = crypto.randomUUID();
  const e2e = { v: 2, kv: 1, iv: b64('i', 16), data: b64('d', 100) };
  const path = `/dm/${dm.id}/typing`;
  assert.equal((await call('POST', path, aliceToken, { active: true, stream_id, seq: 1, preview: 'plaintext must not leave' })).status, 204);
  assert.equal((await call('POST', path, aliceToken, { active: true, stream_id, seq: 2, preview: 'not passed', e2e })).status, 204);
  const events = bob.received.filter(event => event.type === 'dm_typing');
  assert.equal(events.length, 2);
  assert.ok(events.every(event => !Object.hasOwn(event, 'preview')));
  assert.equal(events[0].e2e, undefined);
  assert.deepEqual(events[1].e2e, e2e);
  assert.equal(unproved.received.filter(event => event.type === 'dm_typing').length, 0);
});

test('typing-only and disabled account settings cap preview delivery on the server', async (t) => {
  const before = config.dm.e2eEnabled;
  config.dm.e2eEnabled = false;
  t.after(() => { config.dm.e2eEnabled = before; });
  const sessions = new SessionManager({ dbAdapter: db });
  const dmSessions = [];
  for (const mode of ['typing', 'none']) {
    const actor = await db.createUser({ name: `privacy-${mode}`, settings: { dm_realtime_send: mode } });
    const token = (await sessions.createSession(actor.id, {})).token;
    const dm = await db.createGroupDm({ hostId: actor.id, member: [actor.id, bobId], accepted: [actor.id, bobId], title: mode });
    dmSessions.push([dm.id, token]);
  }
  const socket = fakeSocket();
  realtime.register(bobId, socket, SessionManager.hashToken(bobToken));
  for (const [id, token] of dmSessions) {
    const r = await call('POST', `/dm/${id}/typing`, token, { active: true, stream_id: crypto.randomUUID(), seq: 1, preview: 'not permitted' });
    assert.equal(r.status, 204);
  }
  const events = socket.received.filter(event => event.type === 'dm_typing');
  assert.equal(events.length, 1);
  assert.equal(events[0].preview, undefined);
});
