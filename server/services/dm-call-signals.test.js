'use strict';

// DM通話の呼び出し（call:ring）と拒否（call:decline → call:declined）の回帰テスト。
const assert = require('node:assert/strict');
const { test } = require('node:test');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const { CallService } = require('./CallService');
const config = require('../config');

config.dm.e2eEnabled = false;

function fakeSocket() {
  return {
    readyState: 1,
    bufferedAmount: 0,
    sent: [],
    send(data) { this.sent.push(JSON.parse(String(data))); },
    close() {},
  };
}

const ofType = (socket, type) => socket.sent.filter((message) => message.type === type);

async function setup() {
  const db = new InMemoryAdapter();
  const caller = await db.createUser({ name: 'Caller' });
  const callee = await db.createUser({ name: 'Callee' });
  const third = await db.createUser({ name: 'Third' });
  const outsider = await db.createUser({ name: 'Outsider' });
  const dm = await db.createGroupDm({
    hostId: caller.id,
    member: [caller.id, callee.id, third.id],
    accepted: [caller.id, callee.id, third.id],
  });
  const events = [];
  const realtime = {
    sendToUsers(userIds, event) {
      events.push({ userIds: [...userIds].map(Number).sort((a, b) => a - b), event });
      return userIds.length;
    },
    publishDmMessage() {},
    publishDmUnreadCount: async () => {},
  };
  const service = new CallService(realtime, () => db, { recover: false });
  const rings = () => events.filter((entry) => entry.event.type === 'call:ring');
  return { db, caller, callee, third, outsider, dm, rings, service };
}

async function join(service, user, dmId, requestId = 'r1') {
  const socket = fakeSocket();
  await service.handle(socket, user.id, {
    type: 'call:join', kind: 'dm', id: dmId, request_id: requestId, muted: true, camera: false,
  });
  return socket;
}

test('call:ring は参加していない承諾済みメンバーだけに届く', async () => {
  const { caller, callee, third, outsider, dm, rings, service } = await setup();
  const callerSocket = await join(service, caller, dm.id);
  assert.equal(ofType(callerSocket, 'call:joined').length, 1);

  await service.handle(callerSocket, caller.id, { type: 'call:ring', kind: 'dm', id: dm.id });

  assert.equal(rings().length, 1);
  assert.deepEqual(rings()[0].userIds, [callee.id, third.id].sort((a, b) => a - b));
  assert.equal(rings()[0].event.type, 'call:ring');
  assert.equal(rings()[0].event.room, `dm:${dm.id}`);
  assert.equal(rings()[0].event.kind, 'dm');
  assert.equal(String(rings()[0].event.id), String(dm.id));
  assert.equal(rings()[0].event.from, caller.id);
  assert.equal(rings()[0].event.from_name, 'Caller');
  assert.equal(rings()[0].event.ring_ms, 30000);

  // メンバーでない相手は呼び出しも拒否もできない。
  const outsiderSocket = fakeSocket();
  await service.handle(outsiderSocket, outsider.id, { type: 'call:ring', kind: 'dm', id: dm.id });
  await service.handle(outsiderSocket, outsider.id, { type: 'call:decline', kind: 'dm', id: dm.id });
  assert.equal(rings().length, 1);
  assert.ok(ofType(outsiderSocket, 'call:error').length >= 1);
  assert.equal(ofType(callerSocket, 'call:declined').length, 0);

  // 参加済みのメンバーは呼び出し対象から外れる。
  const calleeSocket = await join(service, callee, dm.id, 'r2');
  await service.handle(callerSocket, caller.id, { type: 'call:ring', kind: 'dm', id: dm.id });
  assert.equal(rings().length, 2);
  assert.deepEqual(rings()[1].userIds, [third.id]);

  // 参加した人は拒否シグナルを送れない。
  await service.handle(calleeSocket, callee.id, { type: 'call:decline', kind: 'dm', id: dm.id });
  assert.equal(ofType(callerSocket, 'call:declined').length, 0);
});

test('call:decline は発信者へ call:declined を届ける', async () => {
  const { caller, callee, dm, service } = await setup();
  const callerSocket = await join(service, caller, dm.id);

  const calleeSocket = fakeSocket();
  await service.handle(calleeSocket, callee.id, { type: 'call:decline', kind: 'dm', id: dm.id });

  const declined = ofType(callerSocket, 'call:declined');
  assert.equal(declined.length, 1);
  assert.equal(declined[0].from, callee.id);
  assert.equal(declined[0].room, `dm:${dm.id}`);

  // 通話が無いときの拒否は何もしない。
  const second = await setup();
  const idleSocket = fakeSocket();
  await second.service.handle(idleSocket, second.callee.id, { type: 'call:decline', kind: 'dm', id: second.dm.id });
  assert.equal(ofType(idleSocket, 'call:error').length, 0);
  assert.equal(second.rings().length, 0);
});

test('ステージの call:ring / call:decline は拒否される', async () => {
  const { service, caller } = await setup();
  const socket = fakeSocket();
  await service.handle(socket, caller.id, { type: 'call:ring', kind: 'stage', id: 'no-such-stage' });
  await service.handle(socket, caller.id, { type: 'call:decline', kind: 'stage', id: 'no-such-stage' });
  assert.ok(ofType(socket, 'call:error').length >= 1);
});


test('DM通話の旧一時チャットは明示的に拒否し、通常メッセージや通話機能に影響しない', async (t) => {
  const {db, caller, callee, outsider, dm, service} = await setup();
  t.after(() => service.dispose());
  const a = await join(service, caller, dm.id);
  const b = await join(service, callee, dm.id, 'r2');
  const key = `dm:${dm.id}`;
  const before = structuredClone((await db.getGroupDm(dm.id)).post);
  // 既存の一時チャット管理対象があったと仮定しても、旧経路の操作では変更しない。
  service.rememberChatMessage(key, 'legacy-own-fixture', caller.id);
  for (const [type, payload] of [
    ['call:chat', {text:'old client chat'}],
    ['call:chat-delete', {message_id:'legacy-own-fixture'}],
    ['call:chat-clear', {}],
  ]) {
    await service.handle(a, caller.id, {type,kind:'dm',id:dm.id,request_id:type,...payload});
    const error = ofType(a, 'call:error').at(-1);
    assert.equal(error.request_id, type);
    assert.equal(error.room, key);
    assert.match(error.message, /通常のメッセージ/);
    assert.equal(ofType(a,type).length, 0);
    assert.equal(ofType(b,type).length, 0);
  }
  assert.deepEqual((await db.getGroupDm(dm.id)).post, before);
  assert.equal(service.chatMessages.size, 1);
  assert.ok(service.chatMessages.has('legacy-own-fixture'));
  assert.equal(service.rooms.get(key).get(caller.id).lastChatAt, undefined);

  // 元々DMにはホスト専用のチャット制限操作がない。権限・状態はそのまま。
  await service.handle(a, caller.id, {type:'call:moderate',kind:'dm',id:dm.id,action:'chat',target:callee.id});
  assert.match(ofType(a,'call:error').at(-1).message, /ホストのみ/);
  assert.equal(service.rooms.get(key).get(callee.id).chatDisabled, false);

  // 認可・参加チェックの順は変えない。
  const noRoom = fakeSocket();
  await service.handle(noRoom, callee.id, {type:'call:chat',kind:'dm',id:dm.id,text:'not joined'});
  assert.match(ofType(noRoom,'call:error').at(-1).message, /通話に参加/);
  const nonMember = fakeSocket();
  await service.handle(nonMember, outsider.id, {type:'call:chat',kind:'dm',id:dm.id,text:'unavailable'});
  assert.match(ofType(nonMember,'call:error').at(-1).message, /参加できません/);
  assert.equal(service.rooms.get(key).size, 2);

  // 文字起こしはチャットとは別機能のため、同じDM通話内で従来どおり配信する。
  await service.handle(a,caller.id,{type:'call:state',kind:'dm',id:dm.id,muted:false,camera:true});
  await service.handle(b,callee.id,{type:'call:state',kind:'dm',id:dm.id,muted:true,transcription_enabled:true});
  await service.handle(a,caller.id,{type:'call:transcript',kind:'dm',id:dm.id,text:'fixture transcript'});
  assert.equal(ofType(a,'call:transcript').length,0);
  assert.equal(ofType(b,'call:transcript').at(-1).text,'fixture transcript');
  const candidate = {candidate:{candidate:'fixture ice candidate'}};
  await service.handle(a,caller.id,{type:'call:signal',kind:'dm',id:dm.id,to:callee.id,data:candidate});
  assert.deepEqual(ofType(b,'call:signal').at(-1).data,candidate);
  await service.handle(a,caller.id,{type:'call:screen',kind:'dm',id:dm.id,active:true,stream_id:'fixture-stream',track_id:'fixture-track'});
  assert.equal(ofType(b,'call:screen').at(-1).active,true);
  assert.equal(service.rooms.get(key).size,2);
  assert.deepEqual((await db.getGroupDm(dm.id)).post, before);
});
