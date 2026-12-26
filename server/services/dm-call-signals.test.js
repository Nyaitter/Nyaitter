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
