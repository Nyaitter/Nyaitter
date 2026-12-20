'use strict';

// 第104ラウンド（サーバー認可・脆弱性）の回帰テスト。InMemory + CallService 直結。
// 247: 蹴られたゲストは同一ソケットからの再参加ができない。
// 242: 投稿検索が全フォールバックで statement timeout になったら 503 を返す。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const PostgresAdapter = require('../adapters/database/postgres/PostgresAdapter');
const { CallService, stageSettings } = require('./CallService');
const { createGuestCallSession, getGuestCallSession, guestClientBanKey } = require('./GuestCallSessionService');

function fakeSocket() {
  return {
    readyState: 1, bufferedAmount: 0, sent: [], closed: false,
    send(data) { this.sent.push(String(data)); },
    close() { this.closed = true; },
  };
}

function sentOfType(socket, type) {
  return socket.sent.map((raw) => JSON.parse(raw)).filter((msg) => msg.type === type);
}

async function setupStage({ allowGuestJoin = true } = {}) {
  const db = new InMemoryAdapter();
  const host = await db.createUser({ name: 'host' });
  const space = await db.createSpace({ ownerId: host.id, name: 'stage', visibility: 'public' });
  await db.updateSpace(space.id, {
    stage_settings: JSON.stringify({ version: 1, status: 'live', speaker_ids: [], allow_guest_join: allowGuestJoin }),
  });
  const realtime = { publishDmMessage() {}, async publishDmUnreadCount() {} };
  const svc = new CallService(realtime, () => db, { recover: false });
  return { db, svc, host, stageId: space.id };
}

// index.js の upgrade 時と同じく、禁止キーは接続時に一度だけ作られ、
// ソケットに固定される。
function banKeyFor(guest, stageId, ip) {
  const session = getGuestCallSession(guest.token);
  const clientKey = session?.clientKey ?? ip;
  return clientKey ? guestClientBanKey(String(stageId), clientKey) : null;
}

async function joinGuest(svc, socket, guest, stageId, banKey) {
  await svc.handle(socket, guest.guestId, { type: 'call:join', kind: 'stage', id: stageId }, stageId, banKey);
}

test('247: 蹴られたゲストは同一ソケットの call:join で再参加できない', async (t) => {
  const { db, svc, host, stageId } = await setupStage();
  t.after(() => svc.dispose());
  const ip = '203.0.113.7';
  const guest = createGuestCallSession(stageId, ip);
  const banKey = banKeyFor(guest, stageId, ip);
  const hostSocket = fakeSocket();
  const guestSocket = fakeSocket();
  await svc.handle(hostSocket, host.id, { type: 'call:join', kind: 'stage', id: stageId });
  await joinGuest(svc, guestSocket, guest, stageId, banKey);
  assert.equal(sentOfType(guestSocket, 'call:joined').length, 1);

  await svc.handle(hostSocket, host.id, {
    type: 'call:moderate', kind: 'stage', id: stageId, action: 'kick', target: guest.guestId,
  });
  assert.equal(sentOfType(guestSocket, 'call:kicked').length, 1);
  assert.equal(guestSocket.closed, true);
  assert.equal(getGuestCallSession(guest.token), null);
  const persisted = stageSettings(await db.getSpaceById(stageId))?.banned_guest_keys || [];
  assert.ok(persisted.includes(guestClientBanKey(stageId, ip)));

  guestSocket.sent.length = 0;
  await joinGuest(svc, guestSocket, guest, stageId, banKey);
  assert.equal(sentOfType(guestSocket, 'call:joined').length, 0);
  assert.equal(sentOfType(guestSocket, 'call:error').length, 1);
  assert.match(sentOfType(guestSocket, 'call:error')[0].message, /追放/);
  assert.equal(svc.rooms.get(`stage:${stageId}`)?.has(guest.guestId), false);
});

test('247: 蹴られたゲストは同一ソケットの call:watch でも再参加できない', async (t) => {
  const { svc, host, stageId } = await setupStage();
  t.after(() => svc.dispose());
  const ip = '203.0.113.8';
  const guest = createGuestCallSession(stageId, ip);
  const banKey = banKeyFor(guest, stageId, ip);
  const hostSocket = fakeSocket();
  const guestSocket = fakeSocket();
  await svc.handle(hostSocket, host.id, { type: 'call:join', kind: 'stage', id: stageId });
  await joinGuest(svc, guestSocket, guest, stageId, banKey);
  await svc.handle(hostSocket, host.id, {
    type: 'call:moderate', kind: 'stage', id: stageId, action: 'kick', target: guest.guestId,
  });
  guestSocket.sent.length = 0;
  await svc.handle(guestSocket, guest.guestId, { type: 'call:watch', kind: 'stage', id: stageId }, stageId, banKey);
  assert.equal(sentOfType(guestSocket, 'call:joined').length, 0);
  assert.equal(sentOfType(guestSocket, 'call:watching').length, 0);
  assert.equal(svc.rooms.get(`stage:${stageId}`)?.has(guest.guestId), false);
});

test('247: 正規ゲストの参加・再参加は変わらない', async (t) => {
  const { svc, host, stageId } = await setupStage();
  t.after(() => svc.dispose());
  const ip = '203.0.113.10';
  const guest = createGuestCallSession(stageId, ip);
  const banKey = banKeyFor(guest, stageId, ip);
  const hostSocket = fakeSocket();
  const guestSocket = fakeSocket();
  await svc.handle(hostSocket, host.id, { type: 'call:join', kind: 'stage', id: stageId });
  await joinGuest(svc, guestSocket, guest, stageId, banKey);
  assert.equal(sentOfType(guestSocket, 'call:joined').length, 1);

  // 退出して同じソケットで再参加できる。
  await svc.handle(guestSocket, guest.guestId, { type: 'call:leave', kind: 'stage', id: stageId });
  assert.equal(svc.rooms.get(`stage:${stageId}`)?.has(guest.guestId), false);
  guestSocket.sent.length = 0;
  await joinGuest(svc, guestSocket, guest, stageId, banKey);
  assert.equal(sentOfType(guestSocket, 'call:joined').length, 1);

  // ソケット張り直し＋新規セッションでも参加できる。
  const guest2 = createGuestCallSession(stageId, ip);
  const guestSocket2 = fakeSocket();
  await joinGuest(svc, guestSocket2, guest2, stageId, banKeyFor(guest2, stageId, ip));
  assert.equal(sentOfType(guestSocket2, 'call:joined').length, 1);

  // 別 IP の正規ゲストも参加でき、再検証で追い出されない。
  const guest3 = createGuestCallSession(stageId, '203.0.113.11');
  const guestSocket3 = fakeSocket();
  await joinGuest(svc, guestSocket3, guest3, stageId, banKeyFor(guest3, stageId, '203.0.113.11'));
  assert.equal(sentOfType(guestSocket3, 'call:joined').length, 1);
  await svc.refreshStageUnlocked(stageId);
  assert.equal(svc.rooms.get(`stage:${stageId}`)?.has(guest.guestId), true);
  assert.equal(svc.rooms.get(`stage:${stageId}`)?.has(guest2.guestId), true);
  assert.equal(svc.rooms.get(`stage:${stageId}`)?.has(guest3.guestId), true);
});

test('247: 別プロセスで追放されたゲストは再検証で追い出され、再参加も弾かれる', async (t) => {
  const { db, host, stageId } = await setupStage();
  const realtime = { publishDmMessage() {}, async publishDmUnreadCount() {} };
  const svc1 = new CallService(realtime, () => db, { recover: false });
  const svc2 = new CallService(realtime, () => db, { recover: false });
  t.after(() => { svc1.dispose(); svc2.dispose(); });
  const ip = '203.0.113.12';
  const guest = createGuestCallSession(stageId, ip);
  const banKey = banKeyFor(guest, stageId, ip);
  const hostSocket = fakeSocket();
  const guestSocket1 = fakeSocket();
  const guestSocket2 = fakeSocket();
  await svc1.handle(hostSocket, host.id, { type: 'call:join', kind: 'stage', id: stageId });
  await svc2.handle(hostSocket, host.id, { type: 'call:join', kind: 'stage', id: stageId });
  await joinGuest(svc1, guestSocket1, guest, stageId, banKey);
  await joinGuest(svc2, guestSocket2, guest, stageId, banKey);
  assert.equal(sentOfType(guestSocket2, 'call:joined').length, 1);

  // svc1 側のホストが蹴る。svc2 の参加行は残ったままになる。
  await svc1.handle(hostSocket, host.id, {
    type: 'call:moderate', kind: 'stage', id: stageId, action: 'kick', target: guest.guestId,
  });
  assert.equal(guestSocket1.closed, true);
  assert.equal(svc2.rooms.get(`stage:${stageId}`)?.has(guest.guestId), true);

  // svc2 側の同一ソケットからの再参加は弾かれる。
  guestSocket2.sent.length = 0;
  await joinGuest(svc2, guestSocket2, guest, stageId, banKey);
  assert.equal(sentOfType(guestSocket2, 'call:joined').length, 0);

  // 再検証でも追い出される。
  await svc2.refreshStageUnlocked(stageId);
  assert.equal(svc2.rooms.get(`stage:${stageId}`)?.has(guest.guestId), false);
});

function timeoutPool() {
  const error = () => {
    const e = new Error('canceling statement due to statement timeout');
    e.code = '57014';
    return e;
  };
  const client = {
    query: async () => { throw error(); },
    release() {},
  };
  return {
    query: async () => { throw error(); },
    connect: async () => client,
    end: async () => {},
  };
}

test('242: 単純検索が全フォールバックで statement timeout になったら 503 を返す', async () => {
  const adapter = new PostgresAdapter({});
  adapter.pool = timeoutPool();
  const error = await adapter.searchPostIds('猫', 32, 0, null, 1000, {}).then(
    () => null,
    (e) => e,
  );
  assert.ok(error);
  assert.equal(error.code, '57014');
  assert.equal(error.statusCode, 503);
});

test('242: 高度検索が全フォールバックで statement timeout になったら 503 を返す', async () => {
  const adapter = new PostgresAdapter({});
  adapter.pool = timeoutPool();
  const searchFilters = { tokens: [{ type: 'text', value: '猫' }, { type: 'text', value: '今日' }] };
  const error = await adapter.searchPostIds('猫 今日', 32, 0, null, 1000, { searchFilters }).then(
    () => null,
    (e) => e,
  );
  assert.ok(error);
  assert.equal(error.code, '57014');
  assert.equal(error.statusCode, 503);
});

test('242: 制限時間以外の検索エラーはそのまま返す', async () => {
  const adapter = new PostgresAdapter({});
  const other = new Error('relation "posts" does not exist');
  other.code = '42P01';
  adapter.pool = {
    query: async () => { throw other; },
    connect: async () => ({ query: async () => { throw other; }, release() {} }),
    end: async () => {},
  };
  const error = await adapter.searchPostIds('猫', 32, 0, null, 1000, {}).then(
    () => null,
    (e) => e,
  );
  assert.equal(error, other);
  assert.equal(error.statusCode, undefined);
});
