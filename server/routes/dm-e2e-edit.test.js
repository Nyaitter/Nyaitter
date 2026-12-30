'use strict';

// 暗号化メッセージの編集（封筒の差し替え）のテスト。

const assert = require('node:assert/strict');
const { test, before, after } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const config = require('../config');
const dmRouter = require('./dm');
const { CallService } = require('../services/CallService');
const ConnectionManager = require('../services/realtime/ConnectionManager');
const crypto = require('node:crypto');

const b64 = (char, length) => char.repeat(length);
const material = (seed) => ({
  public_key: b64(seed, 100),
  wrapped_private_key: b64(seed.toLowerCase(), 120),
  salt: b64('s', 22),
  challenge: b64(seed.toLowerCase(), 80),
  kdf_params: { algorithm: 'PBKDF2-HMAC-SHA256', iterations: 1200000 },
});

let server;
let app;
let base;
let db;
let aliceId;
let bobId;
let aliceToken;
let bobToken;
let dmId;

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

  app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('/dm', dmRouter);
  server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  base = `http://127.0.0.1:${server.address().port}`;

  for (const [token, seed] of [[aliceToken, 'A'], [bobToken, 'B']]) {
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


test('DM通話に参加中も通常の暗号化メッセージの送信・返信・編集・反応・削除を同じ履歴と配信で扱う', async t => {
  const realtime = new ConnectionManager();
  const service = new CallService(realtime, () => db, {recover:false});
  app.locals.realtime = realtime;
  app.locals.calls = service;
  function socket() {
    return {readyState:1, bufferedAmount:0, received:[], on(){},
      send(data){this.received.push(JSON.parse(String(data)));}, close(){}, terminate(){}};
  }
  const a=socket(),b=socket();
  realtime.register(aliceId,a,SessionManager.hashToken(aliceToken));
  realtime.register(bobId,b,SessionManager.hashToken(bobToken));
  t.after(() => {
    realtime.unregister(aliceId,a);realtime.unregister(bobId,b);
    service.dispose();
    delete app.locals.realtime;delete app.locals.calls;
  });
  const act=(ws,uid,type,payload={})=>service.handle(ws,uid,{type,kind:'dm',id:dmId,...payload});
  await act(a,aliceId,'call:join');
  await act(b,bobId,'call:join');
  assert.ok(a.received.some(event=>event.type==='call:joined'));
  assert.ok(b.received.some(event=>event.type==='call:joined'));
  const historyBefore=structuredClone((await db.getGroupDm(dmId)).post);
  await act(a,aliceId,'call:chat',{text:'old plaintext fixture',request_id:'wrong-chat'});
  assert.match(a.received.find(event=>event.type==='call:error'&&event.request_id==='wrong-chat')?.message,/通常のメッセージ/);
  assert.ok(!b.received.some(event=>event.type==='call:chat'));
  assert.deepEqual((await db.getGroupDm(dmId)).post,historyBefore);

  const key=`attachments/${aliceId}/fedcba9876543210fedcba9876543210--n-YWJj.nye`;
  const envelope={v:2,kv:1,iv:b64('i',16),data:b64('z',100)};
  const request_id=crypto.randomUUID();
  const payload={message:{type:'user',content:'',e2e:envelope,attachments:[{id:key,e2e:{v:1,kv:1}}]},request_id};
  const sent=await call('POST',`/dm/${dmId}/messages`,aliceToken,payload);
  assert.equal(sent.status,201);
  const messageId=sent.data.message.id;
  const replay=await call('POST',`/dm/${dmId}/messages`,aliceToken,payload);
  assert.equal(replay.status,201);
  assert.equal(replay.data.message.id,messageId);
  assert.equal(b.received.filter(event=>event.type==='dm_message'&&event.message?.id===messageId).length,1);
  const delivered=b.received.find(event=>event.type==='dm_message'&&event.message?.id===messageId);
  assert.deepEqual(delivered.message.e2e,envelope);
  assert.equal(delivered.message.content,'');
  assert.deepEqual(delivered.message.attachments,[{id:key,e2e:{v:1,kv:1}}]);
  const get=await call('GET',`/dm/${dmId}`,bobToken);
  assert.equal(get.status,200);
  assert.deepEqual(get.data.dm[0].post.find(m=>m.id===messageId).e2e,envelope);

  await act(a,aliceId,'call:chat-delete',{message_id:messageId,request_id:'wrong-delete'});
  await act(a,aliceId,'call:chat-clear',{request_id:'wrong-clear'});
  for(const id of ['wrong-delete','wrong-clear'])assert.match(a.received.find(event=>event.type==='call:error'&&event.request_id===id)?.message,/通常のメッセージ/);
  assert.ok((await db.getGroupDm(dmId)).post.some(m=>m.id===messageId));

  const reply=await call('POST',`/dm/${dmId}/messages`,bobToken,{message:{type:'user',content:'',e2e:{v:2,kv:1,iv:b64('r',16),data:b64('q',100)},reply_to:messageId}});
  assert.equal(reply.status,201);
  assert.equal(reply.data.message.reply_to,messageId);
  assert.ok(a.received.some(event=>event.type==='dm_message'&&event.message?.id===reply.data.message.id));
  const changed={v:2,kv:1,iv:b64('j',16),data:b64('v',100)};
  const edited=await call('PATCH',`/dm/${dmId}/messages/${messageId}`,aliceToken,{e2e:changed});
  assert.equal(edited.status,200);
  assert.deepEqual(edited.data.message.e2e,changed);
  assert.deepEqual(b.received.find(event=>event.type==='dm_message_edited'&&event.message?.id===messageId)?.message.e2e,changed);
  const reaction=await call('POST',`/dm/${dmId}/messages/${messageId}/reactions`,bobToken,{reaction:'👍'});
  assert.equal(reaction.status,200);
  assert.ok(a.received.some(event=>event.type==='dm_message_reaction'&&event.message_id===messageId));
  const deleted=await call('DELETE',`/dm/${dmId}/messages/${messageId}`,aliceToken);
  assert.equal(deleted.status,200);
  assert.ok(b.received.some(event=>event.type==='dm_message_deleted'&&event.message_id===messageId));
  assert.ok(!(await db.getGroupDm(dmId)).post.some(m=>m.id===messageId));
  assert.equal(service.rooms.get(`dm:${dmId}`).size,2);
  assert.ok(!a.received.some(event=>event.type==='call:chat'||event.type==='call:chat-delete'||event.type==='call:chat-clear'));
  assert.ok(!b.received.some(event=>event.type==='call:chat'||event.type==='call:chat-delete'||event.type==='call:chat-clear'));
});
