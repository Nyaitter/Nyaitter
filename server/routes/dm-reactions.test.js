'use strict';

// DM メッセージのリアクション API とリアルタイム配信のテスト。

const assert = require('node:assert/strict');
const { test, before, after } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const ConnectionManager = require('../services/realtime/ConnectionManager');
const { applyDmReaction, normalizeDmReactions, normalizeDmReaction } = require('../utils/dmReactions');
const config = require('../config');
const dmRouter = require('./dm');

config.dm.e2eEnabled = false;

let server;
let base;
let db;
let aliceId;
let bobId;
let carolId;
let aliceToken;
let bobToken;
let carolToken;
let dmId;
let messageId;
let realtimeEvents;

const emojiAt = (index) => String.fromCodePoint(0x1F600 + index);

before(async () => {
  db = new InMemoryAdapter();
  const alice = await db.createUser({ scid: 'react_alice', name: 'Alice', auth_provider: 'scratch' });
  const bob = await db.createUser({ scid: 'react_bob', name: 'Bob', auth_provider: 'scratch' });
  const carol = await db.createUser({ scid: 'react_carol', name: 'Carol', auth_provider: 'scratch' });
  aliceId = alice.id;
  bobId = bob.id;
  carolId = carol.id;
  const sessions = new SessionManager({ dbAdapter: db });
  aliceToken = (await sessions.createSession(aliceId, {})).token;
  bobToken = (await sessions.createSession(bobId, {})).token;
  carolToken = (await sessions.createSession(carolId, {})).token;

  const dm = await db.createGroupDm({
    hostId: aliceId,
    member: [aliceId, bobId],
    accepted: [aliceId, bobId],
    title: 'reactions',
  });
  dmId = dm.id;

  realtimeEvents = [];
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.locals.realtime = {
    sendToUsers(userIds, event) {
      if (event.type === 'dm_message_reaction') {
        for (const userId of userIds) realtimeEvents.push({ userId, event: structuredClone(event) });
      }
    },
    async publishDmUnreadCount() {},
  };
  app.use('/dm', dmRouter);
  server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  base = `http://127.0.0.1:${server.address().port}`;

  const sent = await call('POST', `/dm/${dmId}/messages`, aliceToken, {
    message: { type: 'user', content: 'hello' },
  });
  assert.equal(sent.status, 201);
  messageId = String(sent.data.message.id);
});

after(() => server.close());

async function call(method, path, token, body) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(base + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

const reactionPath = (targetMessageId = messageId) => `/dm/${dmId}/messages/${targetMessageId}/reactions`;

test('reaction is stored, serialized and broadcast to accepted members', async () => {
  realtimeEvents = [];
  const before = await db.getGroupDm(dmId);
  const added = await call('POST', reactionPath(), bobToken, { reaction: '👍' });
  assert.equal(added.status, 200);
  assert.equal(added.data.success, true);
  assert.equal(added.data.message_id, messageId);
  assert.deepEqual(added.data.reactions, [{ emoji: '👍', users: [bobId] }]);

  const after = await db.getGroupDm(dmId);
  assert.equal(String(after.state_version), String(before.state_version));

  assert.equal(realtimeEvents.length, 2);
  assert.deepEqual(realtimeEvents.map((entry) => entry.userId).sort(), [aliceId, bobId].sort());
  const [first] = realtimeEvents;
  assert.deepEqual(first.event, {
    type: 'dm_message_reaction', dm_id: String(dmId), message_id: messageId,
    reaction_version: added.data.reaction_version, reactions: [{ emoji: '👍', users: [bobId] }],
  });

  const fetched = await call('GET', `/dm/${dmId}`, aliceToken);
  assert.equal(fetched.status, 200);
  const message = fetched.data.dm[0].post.find((item) => item.id === messageId);
  assert.deepEqual(message.reactions, [{ emoji: '👍', users: [bobId] }]);
});

test('adding the same reaction twice is idempotent and another user joins the count', async () => {
  const again = await call('POST', reactionPath(), bobToken, { reaction: '👍' });
  assert.equal(again.status, 200);
  assert.deepEqual(again.data.reactions, [{ emoji: '👍', users: [bobId] }]);

  const joined = await call('POST', reactionPath(), aliceToken, { emoji: '👍' });
  assert.equal(joined.status, 200);
  assert.deepEqual(joined.data.reactions, [{ emoji: '👍', users: [bobId, aliceId] }]);
});

test('removing a reaction is idempotent and keeps other users', async () => {
  const removed = await call('DELETE', reactionPath(), bobToken, { reaction: '👍' });
  assert.equal(removed.status, 200);
  assert.deepEqual(removed.data.reactions, [{ emoji: '👍', users: [aliceId] }]);

  const removedAgain = await call('DELETE', reactionPath(), bobToken, { reaction: '👍' });
  assert.equal(removedAgain.status, 200);
  assert.deepEqual(removedAgain.data.reactions, [{ emoji: '👍', users: [aliceId] }]);

  const cleared = await call('DELETE', reactionPath(), aliceToken, { reaction: '👍' });
  assert.equal(cleared.status, 200);
  assert.deepEqual(cleared.data.reactions, []);
});

test('reaction endpoints validate auth, membership and input', async () => {
  const anonymous = await call('POST', reactionPath(), null, { reaction: '👍' });
  assert.equal(anonymous.status, 401);

  const nonMember = await call('POST', reactionPath(), carolToken, { reaction: '👍' });
  assert.equal(nonMember.status, 403);

  const missingDm = await call('POST', '/dm/no-such-dm/messages/x/reactions', aliceToken, { reaction: '👍' });
  assert.equal(missingDm.status, 404);

  const missingMessage = await call('POST', reactionPath('no-such-message'), aliceToken, { reaction: '👍' });
  assert.equal(missingMessage.status, 404);

  const empty = await call('POST', reactionPath(), aliceToken, { reaction: '   ' });
  assert.equal(empty.status, 400);

  const tooLong = await call('POST', reactionPath(), aliceToken, { reaction: 'a'.repeat(32) });
  assert.equal(tooLong.status, 400);

  const control = await call('POST', reactionPath(), aliceToken, { reaction: '👍\u0007' });
  assert.equal(control.status, 400);

  const tooManyCodePoints = await call('POST', reactionPath(), aliceToken, { reaction: '👍'.repeat(9) });
  assert.equal(tooManyCodePoints.status, 400);
});

test('system messages cannot be reacted to', async () => {
  const system = { id: 'system-1', type: 'system', userid: aliceId, content: '@1 joined', created_at: new Date().toISOString() };
  const dm = await db.getGroupDm(dmId);
  await db.updateGroupDm(dmId, { post: [...dm.post, system] });
  const res = await call('POST', reactionPath('system-1'), aliceToken, { reaction: '👍' });
  assert.equal(res.status, 404);
});

test('a user can add at most 20 different reactions to one message', async () => {
  for (let index = 0; index < 20; index += 1) {
    const res = await call('POST', reactionPath(), bobToken, { reaction: emojiAt(index) });
    assert.equal(res.status, 200, `reaction ${index} should be accepted`);
  }
  const overflow = await call('POST', reactionPath(), bobToken, { reaction: emojiAt(20) });
  assert.equal(overflow.status, 409);

  const removed = await call('DELETE', reactionPath(), bobToken, { reaction: emojiAt(0) });
  assert.equal(removed.status, 200);
  const acceptedAgain = await call('POST', reactionPath(), bobToken, { reaction: emojiAt(20) });
  assert.equal(acceptedAgain.status, 200);
});

test('editing a message keeps its reactions', async () => {
  const edited = await call('PATCH', `/dm/${dmId}/messages/${messageId}`, aliceToken, {
    content: 'hello edited',
  });
  assert.equal(edited.status, 200);
  assert.equal(edited.data.message.content, 'hello edited');
  assert.equal(edited.data.message.reactions.length, 20);
});

test('E2EE messages accept reactions as metadata without decrypting', async () => {
  const e2eMessage = {
    id: 'e2e-1',
    type: 'user',
    userid: aliceId,
    content: '',
    e2e: { v: 2, kv: 1, iv: 'a'.repeat(22), data: 'b'.repeat(100) },
    created_at: new Date().toISOString(),
  };
  const dm = await db.getGroupDm(dmId);
  await db.updateGroupDm(dmId, { post: [...dm.post, e2eMessage] });
  const res = await call('POST', reactionPath('e2e-1'), bobToken, { reaction: '🎉' });
  assert.equal(res.status, 200);
  assert.deepEqual(res.data.reactions, [{ emoji: '🎉', users: [bobId] }]);
});

test('reaction helpers normalize and enforce limits', () => {
  assert.deepEqual(normalizeDmReactions('not-an-array'), []);
  assert.deepEqual(normalizeDmReactions([{ emoji: '👍', users: ['1', 1, -1, 'x'] }, { emoji: '', users: [1] }, null]), [
    { emoji: '👍', users: [1] },
  ]);
  assert.equal(applyDmReaction([], { emoji: ' ', userId: 1, action: 'add' }).error, 'invalid_emoji');
  assert.equal(applyDmReaction([], { emoji: '👍', userId: 1, action: 'bad' }).error, 'invalid_action');
  assert.deepEqual(applyDmReaction([], { emoji: ' 👍 ', userId: 1, action: 'add' }).reactions, [
    { emoji: '👍', users: [1] },
  ]);
});

test('ConnectionManager.publishDmReaction sends a dm_message_reaction event', () => {
  const manager = new ConnectionManager();
  const events = [];
  manager.sendToUser = (userId, event) => {
    events.push({ userId, event });
    return true;
  };
  manager.publishDmReaction(7, 'dm-1', 'msg-1', [{ emoji: '👍', users: [7] }], {
    emoji: '👍',
    user_id: 7,
    action: 'add',
  });
  assert.equal(events.length, 1);
  assert.equal(events[0].userId, 7);
  assert.deepEqual(events[0].event, {
    type: 'dm_message_reaction',
    dm_id: 'dm-1',
    message_id: 'msg-1',
    reactions: [{ emoji: '👍', users: [7] }],
    emoji: '👍',
    user_id: 7,
    action: 'add',
  });
});


test('NyarkDown built-in and Hub emoji tokens and non-preset Unicode are retained in the real DM reaction path', async () => {
  const sent = await call('POST', `/dm/${dmId}/messages`, aliceToken, {
    message: { type: 'user', content: 'emoji fixture' },
  });
  assert.equal(sent.status, 201);
  const id = String(sent.data.message.id);
  // _good_ is a shipped NEmoji; Hub IDs follow the existing 40+40 grammar.
  const values = ['_good_', '_veryx2-long-cat_', '_fixture-set:fixture_emoji_',
    `_${'s'.repeat(40)}:${'e'.repeat(40)}_`, '🫠', '👩🏽‍💻', '🇯🇵'];
  realtimeEvents = [];
  let version = 0;
  for (const value of values) {
    const eventStart = realtimeEvents.length;
    const response = await call('POST', reactionPath(id), bobToken, { reaction: value });
    assert.equal(response.status, 200, value);
    assert.ok(response.data.reactions.some(entry => entry.emoji === value && entry.users.includes(bobId)), value);
    assert.equal(response.data.reaction_version, ++version);
    const delivered = realtimeEvents.slice(eventStart);
    assert.deepEqual(delivered.map(entry => entry.userId).sort(), [aliceId, bobId].sort());
    for (const entry of delivered) assert.deepEqual(entry.event, {
      type: 'dm_message_reaction', dm_id: String(dmId), message_id: id,
      reaction_version: version, reactions: response.data.reactions,
    });
  }
  const fetched = await call('GET', `/dm/${dmId}`, aliceToken);
  assert.equal(fetched.status, 200);
  assert.deepEqual(fetched.data.dm[0].post.find(item => item.id === id).reactions,
    values.map(emoji => ({ emoji, users: [bobId] })));
  assert.equal(realtimeEvents.length, values.length * 2);
  assert.ok(realtimeEvents.every(event => [aliceId, bobId].includes(event.userId)));
  assert.deepEqual(realtimeEvents.at(-1).event.reactions, values.map(emoji => ({ emoji, users: [bobId] })));
  assert.equal((await call('POST', reactionPath(id), carolToken, { reaction: '_good_' })).status, 403);
  for (const value of values) {
    const eventStart = realtimeEvents.length;
    const removed = await call('DELETE', reactionPath(id), bobToken, { reaction: value });
    assert.equal(removed.status, 200, value);
    assert.ok(!removed.data.reactions.some(entry => entry.emoji === value));
    assert.equal(removed.data.reaction_version, ++version);
    const delivered = realtimeEvents.slice(eventStart);
    assert.deepEqual(delivered.map(entry => entry.userId).sort(), [aliceId, bobId].sort());
    for (const entry of delivered) assert.deepEqual(entry.event, {
      type: 'dm_message_reaction', dm_id: String(dmId), message_id: id,
      reaction_version: version, reactions: removed.data.reactions,
    });
  }
});

test('custom emoji token validation is bounded and does not accept markup, URLs or unrelated strings', async () => {
  const valid = [`_${'a'.repeat(80)}_`, `_${'s'.repeat(40)}:${'e'.repeat(40)}_`, '_good_', '👩🏽‍💻'];
  for (const value of valid) {
    assert.equal(normalizeDmReaction(value), value);
    assert.deepEqual(normalizeDmReactions([{ emoji: value, users: [1] }]), [{ emoji: value, users: [1] }]);
  }
  const invalid = [`_${'a'.repeat(81)}_`, `_${'s'.repeat(41)}:e_`, `_s:${'e'.repeat(41)}_`,
    '_s:../x_', '_s:https://example.test_', '_<img>_', '_space id_', '_a:b:c_', 'plain string', '👍'.repeat(9)];
  for (const value of invalid) {
    assert.equal(normalizeDmReaction(value), null, value);
    assert.equal((await call('POST', reactionPath('e2e-1'), bobToken, { reaction: value })).status, 400, value);
  }
});

test('custom reactions on encrypted messages are independent of ciphertext and membership checks', async () => {
  const before = (await db.getGroupDm(dmId)).post.find(item => item.id === 'e2e-1');
  const value = '_fixture-set:emoji_';
  const result = await call('POST', reactionPath('e2e-1'), bobToken, { reaction: value });
  assert.equal(result.status, 200);
  const after = (await db.getGroupDm(dmId)).post.find(item => item.id === 'e2e-1');
  assert.deepEqual(after.e2e, before.e2e);
  assert.equal(after.content, before.content);
  assert.ok(after.reactions.some(entry => entry.emoji === value));
  assert.equal((await call('POST', reactionPath('e2e-1'), carolToken, { reaction: value })).status, 403);
  assert.equal((await call('POST', reactionPath('system-1'), aliceToken, { reaction: value })).status, 404);
  assert.equal((await call('DELETE', reactionPath('e2e-1'), bobToken, { reaction: value })).status, 200);
});

test('actual D1 worker preserves long custom reactions in its JSON row and enforces membership', async (t) => {
  const { DatabaseSync } = require('node:sqlite');
  const { pathToFileURL } = require('node:url');
  const path = require('node:path');
  const D1Adapter = require('../adapters/database/d1/D1Adapter');
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  sql.exec('CREATE TABLE group_dms (id TEXT PRIMARY KEY, member TEXT, unread TEXT, post TEXT)');
  const message = { id: 'm', type: 'user', userid: 1, content: '', e2e: { v: 2, kv: 1, iv: 'x', data: 'y' } };
  sql.prepare('INSERT INTO group_dms VALUES (?, ?, ?, ?)').run(
    'd', '[1,2,3]', '{"_accepted":[1,2]}', JSON.stringify([message]));
  const binding = {
    prepare(statement) {
      let args = [];
      return {
        bind(...values) { args = values; return this; },
        async first() { return sql.prepare(statement).get(...args) ?? null; },
        async all() { return { results: sql.prepare(statement).all(...args) }; },
        async run() { return { meta: { changes: sql.prepare(statement).run(...args).changes } }; },
      };
    },
  };
  const worker = (await import(pathToFileURL(path.join(__dirname, '../../workers/d1-proxy/src/index.js')))).default;
  const adapter = new D1Adapter({ workerUrl: 'https://d1-proxy.test', authToken: 'fixture' });
  adapter.fetchImpl = (url, init) => worker.fetch(new Request(url, init), { DB: binding, AUTH_TOKEN: 'fixture' });
  const target = await adapter.getGroupDmReactionTarget('d', 'm', 2);
  assert.deepEqual(target.audience, [1, 2]);
  assert.equal(await adapter.getGroupDmReactionTarget('d', 'm', 3), null);
  const expected = { senderId: 1, member: target.member, audience: target.audience };
  const values = [`_${'s'.repeat(40)}:${'e'.repeat(40)}_`, '_veryx2-long-cat_', '👩🏽‍💻'];
  for (let i = 0; i < values.length; i++) {
    const result = await adapter.setGroupDmReaction('d', 'm', 2, values[i], true, expected);
    assert.equal(result.changed, true);
    assert.equal(result.message.reaction_version, i + 1);
    assert.deepEqual(result.message.e2e, message.e2e);
    assert.deepEqual(result.message.reactions, values.slice(0, i + 1).map(emoji => ({ emoji, users: [2] })));
    const stored = JSON.parse(sql.prepare('SELECT post FROM group_dms WHERE id = ?').get('d').post)[0];
    assert.deepEqual(stored, result.message);
  }
  assert.equal((await adapter.setGroupDmReaction('d', 'm', 3, '_good_', true, expected)).error, 'not_found');
  assert.equal((await adapter.setGroupDmReaction('d', 'm', 2, '_s:../x_', true, expected)).error, 'invalid');
  const removed = await adapter.setGroupDmReaction('d', 'm', 2, values[0], false, expected);
  assert.equal(removed.message.reaction_version, 4);
  assert.deepEqual(removed.message.reactions, values.slice(1).map(emoji => ({ emoji, users: [2] })));
  assert.deepEqual((await adapter.getGroupDmReactionTarget('d', 'm', 2)).message, removed.message);
});
