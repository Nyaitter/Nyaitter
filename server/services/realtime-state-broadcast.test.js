'use strict';

// 状態が変わらない通話・ボイスの状態通知を連投しても、参加者全員への
// 名簿配信や DB 参照が繰り返されないことの回帰テスト。
// 変化がある通知は従来どおり1回だけ配信される。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { CallService } = require('./CallService');
const ConnectionManager = require('./realtime/ConnectionManager');

function fakeSocket() {
  return {
    readyState: 1, bufferedAmount: 0, sent: [],
    send(data) { this.sent.push(String(data)); },
    close() {},
  };
}

function rosterCount(socket, type) {
  return socket.sent.filter((m) => m.includes(type)).length;
}

test('call:state は状態が変わらない連投で名簿配信と DB 参照を繰り返さない', async () => {
  let reputationQueries = 0;
  const users = { 1: { id: 1, name: 'A', settings: {} }, 2: { id: 2, name: 'B', settings: {} } };
  const db = {
    async getGroupDm(id) { return { id, member: [1, 2], accepted: [1, 2], title: 'dm' }; },
    async getUserById(id) { return users[id] || null; },
    async getUsersByIds(ids) { return ids.map((i) => users[i]).filter(Boolean); },
    async getReputationDisplayContext(ids) {
      reputationQueries += 1;
      return { users: ids.map((i) => users[i]).filter(Boolean), profiles: {} };
    },
    async appendToGroupDm() { return { member: [1, 2] }; },
  };
  const realtime = { publishDmMessage() {}, async publishDmUnreadCount() {} };
  const svc = new CallService(realtime, () => db, { recover: false });
  const s1 = fakeSocket(); const s2 = fakeSocket();
  await svc.handle(s1, 1, { type: 'call:join', kind: 'dm', id: 'room1', muted: true });
  await svc.handle(s2, 2, { type: 'call:join', kind: 'dm', id: 'room1', muted: true });
  s1.sent.length = 0; s2.sent.length = 0; reputationQueries = 0;

  for (let i = 0; i < 20; i++) {
    await svc.handle(s1, 1, { type: 'call:state', kind: 'dm', id: 'room1', muted: true });
  }
  assert.equal(rosterCount(s2, 'call:roster'), 0);
  assert.equal(reputationQueries, 0);

  // 実際にミュートを解除したら1回だけ配信され、同じ内容の再送では配信されない。
  await svc.handle(s1, 1, { type: 'call:state', kind: 'dm', id: 'room1', muted: false });
  assert.equal(rosterCount(s2, 'call:roster'), 1);
  assert.equal(reputationQueries, 1);
  await svc.handle(s1, 1, { type: 'call:state', kind: 'dm', id: 'room1', muted: false });
  assert.equal(rosterCount(s2, 'call:roster'), 1);
  assert.equal(reputationQueries, 1);
});

test('space:voice_state は状態が変わらない連投で名簿配信を繰り返さない', () => {
  const cm = new ConnectionManager();
  let publishes = 0;
  const orig = cm.sendToUsers.bind(cm);
  cm.sendToUsers = (ids, event) => { publishes += 1; return orig(ids, event); };
  const s1 = fakeSocket(); const s2 = fakeSocket();
  cm.joinSpaceVoice(1, '123e4567-e89b-42d3-a456-426614174000', '123e4567-e89b-42d3-a456-426614174001', s1, { muted: true, deafened: false });
  cm.joinSpaceVoice(2, '123e4567-e89b-42d3-a456-426614174000', '123e4567-e89b-42d3-a456-426614174001', s2, { muted: false, deafened: false });
  publishes = 0;

  for (let i = 0; i < 20; i++) cm.updateSpaceVoiceState(1, '123e4567-e89b-42d3-a456-426614174000', '123e4567-e89b-42d3-a456-426614174001', { muted: true });
  assert.equal(publishes, 0);

  // 実際に変化したら1回だけ配信される。
  cm.updateSpaceVoiceState(1, '123e4567-e89b-42d3-a456-426614174000', '123e4567-e89b-42d3-a456-426614174001', { muted: false });
  assert.equal(publishes, 1);
  cm.updateSpaceVoiceState(1, '123e4567-e89b-42d3-a456-426614174000', '123e4567-e89b-42d3-a456-426614174001', { muted: false });
  assert.equal(publishes, 1);

  // 同じ接続・同じ状態での再参加も再配信しないが、名簿は返る。
  const roster = cm.joinSpaceVoice(1, '123e4567-e89b-42d3-a456-426614174000', '123e4567-e89b-42d3-a456-426614174001', s1, { muted: false, deafened: false });
  assert.equal(publishes, 1);
  assert.equal(roster.length, 2);
});

test('space:leave_voice は在室していないユーザーの退出で名簿配信を繰り返さない', () => {
  const cm = new ConnectionManager();
  let publishes = 0;
  const orig = cm.sendToUsers.bind(cm);
  cm.sendToUsers = (ids, event) => { publishes += 1; return orig(ids, event); };
  const s1 = fakeSocket(); const s2 = fakeSocket();
  cm.register(1, s1); cm.register(2, s2);
  cm.joinSpaceVoice(1, '123e4567-e89b-42d3-a456-426614174000', '123e4567-e89b-42d3-a456-426614174001', s1, {});
  cm.joinSpaceVoice(2, '123e4567-e89b-42d3-a456-426614174000', '123e4567-e89b-42d3-a456-426614174001', s2, {});
  publishes = 0;

  // 未参加ユーザーの退出と、退出済みユーザーの退出の連投は配信しない。
  for (let i = 0; i < 10; i++) cm.leaveSpaceVoice(3, '123e4567-e89b-42d3-a456-426614174000', '123e4567-e89b-42d3-a456-426614174001');
  assert.equal(publishes, 0);
  const roster = cm.leaveSpaceVoice(1, '123e4567-e89b-42d3-a456-426614174000', '123e4567-e89b-42d3-a456-426614174001');
  assert.equal(publishes, 1);
  assert.equal(roster.length, 1);
  for (let i = 0; i < 10; i++) cm.leaveSpaceVoice(1, '123e4567-e89b-42d3-a456-426614174000', '123e4567-e89b-42d3-a456-426614174001');
  assert.equal(publishes, 1);
  // 退出した本人には名簿が返る。
  assert.equal(cm.leaveSpaceVoice(1, '123e4567-e89b-42d3-a456-426614174000', '123e4567-e89b-42d3-a456-426614174001').length, 1);
});

test('connect:join は同じ接続からの再参加で名簿配信を繰り返さない', async () => {
  const cm = new ConnectionManager();
  let publishes = 0;
  const orig = cm.sendToUsers.bind(cm);
  cm.sendToUsers = (ids, event) => { publishes += 1; return orig(ids, event); };
  const s1 = fakeSocket(); const s2 = fakeSocket();
  cm.register(1, s1); cm.register(2, s2);
  cm.joinConnect(1, 'inst1', s1);
  cm.joinConnect(2, 'inst1', s2);
  publishes = 0;
  const joinedAt = cm.getConnectRoster('inst1').find((r) => r.user_id === 1).joined_at;

  await new Promise((resolve) => setTimeout(resolve, 5));
  for (let i = 0; i < 10; i++) cm.joinConnect(1, 'inst1', s1);
  assert.equal(publishes, 0);
  // 参加時刻も書き換わらないが、名簿は返る。
  assert.equal(cm.getConnectRoster('inst1').find((r) => r.user_id === 1).joined_at, joinedAt);
  assert.equal(cm.joinConnect(1, 'inst1', s1).length, 2);

  // 別の接続への移行は従来どおり配信される。
  const s1b = fakeSocket();
  cm.register(1, s1b);
  cm.joinConnect(1, 'inst1', s1b);
  assert.equal(publishes, 1);
});

function dmCallFixture() {
  let reputationQueries = 0;
  const users = { 1: { id: 1, name: 'A', settings: {} }, 2: { id: 2, name: 'B', settings: {} } };
  const db = {
    async getGroupDm(id) { return { id, member: [1, 2], accepted: [1, 2], title: 'dm' }; },
    async getUserById(id) { return users[id] || null; },
    async getUsersByIds(ids) { return ids.map((i) => users[i]).filter(Boolean); },
    async getReputationDisplayContext(ids) {
      reputationQueries += 1;
      return { users: ids.map((i) => users[i]).filter(Boolean), profiles: {} };
    },
    async appendToGroupDm() { return { member: [1, 2] }; },
  };
  const realtime = { publishDmMessage() {}, async publishDmUnreadCount() {} };
  const svc = new CallService(realtime, () => db, { recover: false });
  return { svc, reputationQueries: () => reputationQueries, resetReputation: () => { reputationQueries = 0; } };
}

test('call:join は状態が変わらない再参加で名簿配信を繰り返さない', async () => {
  const { svc, reputationQueries, resetReputation } = dmCallFixture();
  const s1 = fakeSocket(); const s2 = fakeSocket();
  await svc.handle(s1, 1, { type: 'call:join', kind: 'dm', id: 'room1', muted: true });
  await svc.handle(s2, 2, { type: 'call:join', kind: 'dm', id: 'room1', muted: true });
  s1.sent.length = 0; s2.sent.length = 0; resetReputation();

  for (let i = 0; i < 10; i++) {
    await svc.handle(s1, 1, { type: 'call:join', kind: 'dm', id: 'room1', muted: true });
  }
  assert.equal(rosterCount(s2, 'call:roster'), 0);
  // 本人への参加応答は毎回返り、その分の名簿取得だけが行われる。
  assert.equal(rosterCount(s1, 'call:joined'), 10);
  assert.equal(reputationQueries(), 10);

  // 状態が変わる再参加は1回だけ配信される。
  await svc.handle(s1, 1, { type: 'call:join', kind: 'dm', id: 'room1', muted: false });
  assert.equal(rosterCount(s2, 'call:roster'), 1);
  await svc.handle(s1, 1, { type: 'call:join', kind: 'dm', id: 'room1', muted: false });
  assert.equal(rosterCount(s2, 'call:roster'), 1);
});

test('call:screen は共有状態が変わらない再送で配信を繰り返さない', async () => {
  const { svc } = dmCallFixture();
  const s1 = fakeSocket(); const s2 = fakeSocket();
  await svc.handle(s1, 1, { type: 'call:join', kind: 'dm', id: 'room1', muted: true });
  await svc.handle(s2, 2, { type: 'call:join', kind: 'dm', id: 'room1', muted: true });
  s1.sent.length = 0; s2.sent.length = 0;

  for (let i = 0; i < 10; i++) {
    await svc.handle(s1, 1, { type: 'call:screen', kind: 'dm', id: 'room1', active: true, stream_id: 'st1', track_id: 'tr1' });
  }
  assert.equal(rosterCount(s2, 'call:screen'), 1);
  // 別のストリームへの切り替えは配信される。
  await svc.handle(s1, 1, { type: 'call:screen', kind: 'dm', id: 'room1', active: true, stream_id: 'st2', track_id: 'tr2' });
  assert.equal(rosterCount(s2, 'call:screen'), 2);
  for (let i = 0; i < 10; i++) {
    await svc.handle(s1, 1, { type: 'call:screen', kind: 'dm', id: 'room1', active: false });
  }
  assert.equal(rosterCount(s2, 'call:screen'), 3);
});

test('call:watch は待機済みの再送で名簿配信を繰り返さない', async () => {
  const stageId = '11111111-1111-4111-8111-111111111111';
  const settings = { version: 1, status: 'scheduled', speaker_ids: [], allow_guest_join: false, host_joined_at: null };
  const space = { id: stageId, name: 'S', description: '', ownerId: 9, visibility: 'public', stage_settings: JSON.stringify(settings) };
  const users = { 1: { id: 1, name: 'A', settings: {} }, 2: { id: 2, name: 'B', settings: {} } };
  let reputationQueries = 0;
  const db = {
    async getSpaceById() { return space; },
    async getUserById(id) { return users[id] || null; },
    async getUsersByIds(ids) { return ids.map((i) => users[i]).filter(Boolean); },
    async getReputationDisplayContext(ids) {
      reputationQueries += 1;
      return { users: ids.map((i) => users[i]).filter(Boolean), profiles: {} };
    },
    async getSpaceMember() { return null; },
    async updateSpace() { return space; },
  };
  const realtime = { publishDmMessage() {}, async publishDmUnreadCount() {} };
  const svc = new CallService(realtime, () => db, { recover: false });
  const s1 = fakeSocket(); const s2 = fakeSocket();
  await svc.handle(s1, 1, { type: 'call:watch', kind: 'stage', id: stageId });
  await svc.handle(s2, 2, { type: 'call:watch', kind: 'stage', id: stageId });
  s1.sent.length = 0; s2.sent.length = 0; reputationQueries = 0;

  for (let i = 0; i < 10; i++) {
    await svc.handle(s1, 1, { type: 'call:watch', kind: 'stage', id: stageId });
  }
  assert.equal(rosterCount(s2, 'call:roster'), 0);
  assert.equal(reputationQueries, 0);
  // 本人への待機応答は毎回返る。
  assert.equal(rosterCount(s1, 'call:watching'), 10);
});
