'use strict';

// 候補82・83・84: ステージの追放・スピーカー除去・ミュート等の永続化の回帰テスト。
// 追放とモデレーションは stage_settings に保存され、CallService の
// 作り直し（再起動相当）や退出→再参加のあとも効き続ける。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const { CallService } = require('./CallService');

function fakeSocket() {
  return {
    readyState: 1, bufferedAmount: 0, sent: [],
    send(data) { this.sent.push(String(data)); },
    close() {},
  };
}

function sentOfType(socket, type) {
  return socket.sent.map((raw) => JSON.parse(raw)).filter((msg) => msg.type === type);
}

function joinedRole(socket) {
  return sentOfType(socket, 'call:joined')[0]?.role;
}

function rosterEntry(socket, userId) {
  const rosters = socket.sent.map((raw) => JSON.parse(raw))
    .filter((msg) => msg.type === 'call:joined' || msg.type === 'call:roster')
    .map((msg) => msg.roster)
    .filter(Boolean);
  const latest = rosters[rosters.length - 1];
  return latest?.find((entry) => Number(entry.user_id) === Number(userId));
}

async function setup({ speakerIds = [] } = {}) {
  const db = new InMemoryAdapter();
  const owner = await db.createUser({ name: 'owner' });
  const speaker = await db.createUser({ name: 'speaker' });
  const audience = await db.createUser({ name: 'audience' });
  const space = await db.createSpace({
    ownerId: owner.id,
    name: 'stage',
    visibility: 'public',
    stage_settings: JSON.stringify({
      version: 1, status: 'live', speaker_ids: speakerIds, allow_guest_join: false,
    }),
  });
  const realtime = { publishDmMessage() {}, async publishDmUnreadCount() {} };
  const svc = new CallService(realtime, () => db, { recover: false });
  return { db, svc, owner, speaker, audience, stageId: space.id };
}

async function join(svc, socket, userId, stageId, extra = {}) {
  await svc.handle(socket, userId, { type: 'call:join', kind: 'stage', id: stageId, ...extra });
}

async function stageSettings(db, stageId) {
  return JSON.parse((await db.getSpaceById(stageId)).stage_settings);
}

test('候補82・83: kick は speaker_ids から除去し追放を永続化するため再起動後の再参加も弾く', async (t) => {
  const { db, svc, owner, speaker, audience, stageId } = await setup({ speakerIds: [] });
  t.after(() => svc.dispose());
  const settingsBefore = await stageSettings(db, stageId);
  assert.deepEqual(settingsBefore.speaker_ids, []);
  await db.updateSpace(stageId, {
    stage_settings: JSON.stringify({ ...settingsBefore, speaker_ids: [speaker.id] }),
  });
  const hostSocket = fakeSocket();
  const speakerSocket = fakeSocket();
  await join(svc, hostSocket, owner.id, stageId);
  await join(svc, speakerSocket, speaker.id, stageId);
  assert.equal(joinedRole(speakerSocket), 'speaker');

  await svc.handle(hostSocket, owner.id, {
    type: 'call:moderate', kind: 'stage', id: stageId, action: 'kick', target: speaker.id,
  });
  assert.equal(sentOfType(speakerSocket, 'call:kicked').length, 1);
  const afterKick = await stageSettings(db, stageId);
  assert.deepEqual(afterKick.speaker_ids, []);
  assert.ok((afterKick.banned_user_ids || []).includes(speaker.id));

  // 再起動相当: 新しい CallService インスタンスでも追放が効く。
  const svc2 = new CallService({ publishDmMessage() {}, async publishDmUnreadCount() {} }, () => db, { recover: false });
  t.after(() => svc2.dispose());
  const rejoinSocket = fakeSocket();
  await join(svc2, rejoinSocket, speaker.id, stageId);
  const errors = sentOfType(rejoinSocket, 'call:error');
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /追放/);
  assert.equal(joinedRole(rejoinSocket), undefined);

  // 追放されていない参加者は従来どおり参加できる。
  const audienceSocket = fakeSocket();
  await join(svc2, audienceSocket, audience.id, stageId);
  assert.equal(joinedRole(audienceSocket), 'audience');
});

test('候補82: 再起動後に追放済みスピーカーが speaker として復帰しない', async (t) => {
  const { db, svc, owner, speaker, stageId } = await setup({ speakerIds: [] });
  t.after(() => svc.dispose());
  const before = await stageSettings(db, stageId);
  await db.updateSpace(stageId, {
    stage_settings: JSON.stringify({ ...before, speaker_ids: [speaker.id] }),
  });
  const hostSocket = fakeSocket();
  const speakerSocket = fakeSocket();
  await join(svc, hostSocket, owner.id, stageId);
  await join(svc, speakerSocket, speaker.id, stageId);
  await svc.handle(hostSocket, owner.id, {
    type: 'call:moderate', kind: 'stage', id: stageId, action: 'kick', target: speaker.id,
  });
  const svc2 = new CallService({ publishDmMessage() {}, async publishDmUnreadCount() {} }, () => db, { recover: false });
  t.after(() => svc2.dispose());
  const rejoinSocket = fakeSocket();
  await join(svc2, rejoinSocket, speaker.id, stageId);
  assert.equal(joinedRole(rejoinSocket), undefined);
  assert.equal(sentOfType(rejoinSocket, 'call:error').length, 1);
});

test('候補84: ホストのミュートは退出→再参加のあとも残る', async (t) => {
  const { db, svc, owner, speaker, stageId } = await setup({ speakerIds: [] });
  t.after(() => svc.dispose());
  const before = await stageSettings(db, stageId);
  await db.updateSpace(stageId, {
    stage_settings: JSON.stringify({ ...before, speaker_ids: [speaker.id] }),
  });
  const hostSocket = fakeSocket();
  const speakerSocket = fakeSocket();
  await join(svc, hostSocket, owner.id, stageId);
  await join(svc, speakerSocket, speaker.id, stageId);
  await svc.handle(hostSocket, owner.id, {
    type: 'call:moderate', kind: 'stage', id: stageId, action: 'mute', target: speaker.id,
  });
  assert.equal(sentOfType(speakerSocket, 'call:moderated')[0]?.value, true);
  assert.equal(rosterEntry(speakerSocket, speaker.id)?.force_muted, true);
  const persisted = await stageSettings(db, stageId);
  assert.equal(persisted.moderated_users?.[String(speaker.id)]?.muted, true);

  await svc.handle(speakerSocket, speaker.id, { type: 'call:leave', kind: 'stage', id: stageId });
  const rejoinSocket = fakeSocket();
  await join(svc, rejoinSocket, speaker.id, stageId);
  assert.equal(joinedRole(rejoinSocket), 'speaker');
  assert.equal(rosterEntry(rejoinSocket, speaker.id)?.force_muted, true);
  assert.equal(rosterEntry(rejoinSocket, speaker.id)?.muted, true);

  // ミュート解除のつもりの call:state は強制ミュートを解かない。
  await svc.handle(rejoinSocket, speaker.id, { type: 'call:state', kind: 'stage', id: stageId, muted: false });
  assert.equal(rosterEntry(rejoinSocket, speaker.id)?.muted, true);

  // ホストがもう一度 mute を押して解除すれば、再参加後も解除されたままになる。
  await svc.handle(hostSocket, owner.id, {
    type: 'call:moderate', kind: 'stage', id: stageId, action: 'mute', target: speaker.id,
  });
  await svc.handle(rejoinSocket, speaker.id, { type: 'call:leave', kind: 'stage', id: stageId });
  const rejoinSocket2 = fakeSocket();
  await join(svc, rejoinSocket2, speaker.id, stageId);
  assert.equal(rosterEntry(rejoinSocket2, speaker.id)?.force_muted, false);
});

test('候補84: ホストのチャット無効化は退出→再参加のあとも残る', async (t) => {
  const { db, svc, owner, speaker, stageId } = await setup({ speakerIds: [] });
  t.after(() => svc.dispose());
  const before = await stageSettings(db, stageId);
  await db.updateSpace(stageId, {
    stage_settings: JSON.stringify({ ...before, speaker_ids: [speaker.id] }),
  });
  const hostSocket = fakeSocket();
  const speakerSocket = fakeSocket();
  await join(svc, hostSocket, owner.id, stageId);
  await join(svc, speakerSocket, speaker.id, stageId);
  await svc.handle(hostSocket, owner.id, {
    type: 'call:moderate', kind: 'stage', id: stageId, action: 'chat', target: speaker.id,
  });
  assert.equal(sentOfType(speakerSocket, 'call:moderated')[0]?.value, true);
  await svc.handle(speakerSocket, speaker.id, { type: 'call:leave', kind: 'stage', id: stageId });
  const rejoinSocket = fakeSocket();
  await join(svc, rejoinSocket, speaker.id, stageId);
  assert.equal(rosterEntry(rejoinSocket, speaker.id)?.chat_disabled, true);
  await svc.handle(rejoinSocket, speaker.id, {
    type: 'call:chat', kind: 'stage', id: stageId, text: 'hello',
  });
  assert.equal(sentOfType(rejoinSocket, 'call:error').length, 1);
});

test('候補76: 10分の猶予中のホスト再参加は role host のまま', async (t) => {
  const { db, svc, owner, stageId } = await setup();
  t.after(() => svc.dispose());
  const hostSocket = fakeSocket();
  await join(svc, hostSocket, owner.id, stageId);
  assert.equal(joinedRole(hostSocket), 'host');
  await svc.handle(hostSocket, owner.id, { type: 'call:leave', kind: 'stage', id: stageId });
  const deadline = Date.now() + 5000;
  for (;;) {
    if ((await stageSettings(db, stageId)).host_absent_since) break;
    if (Date.now() > deadline) throw new Error('host_absent_since was not set');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const rejoinSocket = fakeSocket();
  await join(svc, rejoinSocket, owner.id, stageId);
  assert.equal(joinedRole(rejoinSocket), 'host');
  assert.equal((await stageSettings(db, stageId)).host_absent_since, null);
});

test('挙手の宛先、リアクションの権限、音声接続のリセットを制御する', async (t) => {
  const { db, svc, owner, speaker, audience, stageId } = await setup();
  t.after(() => svc.dispose());
  const settings = await stageSettings(db, stageId);
  await db.updateSpace(stageId, { stage_settings: JSON.stringify({ ...settings, speaker_ids: [speaker.id] }) });
  const hostSocket = fakeSocket(), speakerSocket = fakeSocket(), audienceSocket = fakeSocket();
  await join(svc, hostSocket, owner.id, stageId);
  await join(svc, speakerSocket, speaker.id, stageId);
  await join(svc, audienceSocket, audience.id, stageId);
  const act = (socket, user, type, fields) => svc.handle(socket, user.id, { type, kind: 'stage', id: stageId, ...fields });
  await act(audienceSocket, audience, 'call:hand', { raised: true });
  await act(audienceSocket, audience, 'call:hand', { raised: true });
  assert.deepEqual(sentOfType(hostSocket, 'call:hand').map(event => [event.user_id, event.raised]), [[audience.id, true]]);
  assert.equal(sentOfType(audienceSocket, 'call:hand').length, 1);
  assert.equal(sentOfType(speakerSocket, 'call:hand').length, 0);
  await act(speakerSocket, speaker, 'call:hand', { raised: true });
  assert.equal(sentOfType(speakerSocket, 'call:error').length, 1);
  await act(audienceSocket, audience, 'call:hand', { raised: false });
  assert.equal(sentOfType(hostSocket, 'call:hand').at(-1).raised, false);

  await act(audienceSocket, audience, 'call:reaction', { emoji: '👏' });
  await act(audienceSocket, audience, 'call:reaction', { emoji: '😂' });
  assert.deepEqual(sentOfType(speakerSocket, 'call:reaction').map(event => event.emoji), ['👏']);
  await act(audienceSocket, audience, 'call:moderate', { target: speaker.id, action: 'chat' });
  assert.equal(sentOfType(audienceSocket, 'call:error').length, 1);
  await act(hostSocket, owner, 'call:moderate', { target: audience.id, action: 'chat' });
  await act(audienceSocket, audience, 'call:reaction', { emoji: '🎉' });
  assert.equal(sentOfType(audienceSocket, 'call:error').length, 2);
  assert.equal(sentOfType(speakerSocket, 'call:reaction').length, 1);

  await act(audienceSocket, audience, 'call:signal', { to: speaker.id, data: { reset: true } });
  assert.equal(sentOfType(audienceSocket, 'call:error').length, 3);
  assert.equal(sentOfType(speakerSocket, 'call:signal').length, 0);
  await act(audienceSocket, audience, 'call:signal', { to: owner.id, data: { reset: true } });
  await act(audienceSocket, audience, 'call:signal', { to: owner.id, data: { reset: true } });
  assert.deepEqual(sentOfType(hostSocket, 'call:signal'), [{ type: 'call:signal', room: `stage:${stageId}`, from: audience.id, data: { reset: true } }]);
});


test('ステージのコメント送信・削除・消去・ホスト制限・文字起こしは従来どおり', async t => {
  const {svc, owner, speaker, stageId, db} = await setup();
  t.after(() => svc.dispose());
  const before = await stageSettings(db, stageId);
  await db.updateSpace(stageId,{stage_settings:JSON.stringify({...before,speaker_ids:[speaker.id]})});
  let now = Date.now();
  svc.now = () => now;
  const host = fakeSocket();
  const member = fakeSocket();
  await join(svc,host,owner.id,stageId);
  await join(svc,member,speaker.id,stageId);
  const key = `stage:${stageId}`;
  const act = (socket,user,type,payload={}) => svc.handle(socket,user.id,{kind:'stage',id:stageId,type,...payload});

  await act(member,speaker,'call:chat',{text:'stage comment'});
  const comment=sentOfType(host,'call:chat').at(-1);
  assert.equal(comment.text,'stage comment');
  assert.equal(sentOfType(member,'call:chat').at(-1).id,comment.id);
  await act(member,speaker,'call:chat-delete',{message_id:comment.id});
  assert.equal(sentOfType(host,'call:chat-delete').at(-1).id,comment.id);
  assert.ok(!svc.chatMessages.has(comment.id));

  now += 1000;
  await act(member,speaker,'call:chat',{text:'stage comment for host'});
  const second=sentOfType(host,'call:chat').at(-1);
  await act(host,owner,'call:chat-delete',{message_id:second.id});
  assert.equal(sentOfType(member,'call:chat-delete').at(-1).id,second.id);

  now += 1000;
  await act(host,owner,'call:chat',{text:'host comment'});
  const third=sentOfType(member,'call:chat').at(-1);
  await act(member,speaker,'call:chat-clear');
  assert.match(sentOfType(member,'call:error').at(-1).message,/ホストだけ/);
  assert.ok(svc.chatMessages.has(third.id));
  await act(host,owner,'call:chat-clear');
  assert.equal(sentOfType(member,'call:chat-clear').at(-1).room,key);
  assert.equal(svc.chatMessages.size,0);

  await act(host,owner,'call:moderate',{action:'chat',target:speaker.id});
  assert.equal(sentOfType(member,'call:moderated').at(-1).value,true);
  now += 1000;
  await act(member,speaker,'call:chat',{text:'disabled'});
  assert.match(sentOfType(member,'call:error').at(-1).message,/チャットが無効/);
  await act(member,speaker,'call:state',{muted:false});
  await act(host,owner,'call:state',{muted:false,transcription_enabled:true});
  await act(member,speaker,'call:transcript',{text:'stage transcript'});
  assert.equal(sentOfType(host,'call:transcript').at(-1).text,'stage transcript');
});
