'use strict';

// DM メッセージのリアクション API とリアルタイム配信のテスト。

const assert = require('node:assert/strict');
const { test, before, after } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const ConnectionManager = require('../services/realtime/ConnectionManager');
const { applyDmReaction, normalizeDmReactions } = require('../utils/dmReactions');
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
    publishDmReaction(userId, targetDmId, targetMessageId, reactions, meta) {
      realtimeEvents.push({ userId, dmId: targetDmId, messageId: targetMessageId, reactions, meta });
    },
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
  assert.equal(first.dmId, String(dmId));
  assert.equal(first.messageId, messageId);
  assert.deepEqual(first.reactions, [{ emoji: '👍', users: [bobId] }]);
  assert.deepEqual(first.meta, { emoji: '👍', user_id: bobId, action: 'add' });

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
