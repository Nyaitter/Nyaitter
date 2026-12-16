'use strict';

// 候補75・76・85・86: ステージ招待のグループ禁止・退出ホストの扱い・
// 終了済みステージへの PATCH・ゲスト追放の永続化の回帰テスト。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const crypto = require('node:crypto');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const { CallService } = require('../services/CallService');
const ConnectionManager = require('../services/realtime/ConnectionManager');
const callsRouter = require('./calls');

const GROUP_ID = '123e4567-e89b-42d3-a456-426614174005';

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

async function waitFor(check, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function setup() {
  const db = new InMemoryAdapter();
  const owner = await db.createUser({ name: 'owner' });
  const banned = await db.createUser({ name: 'banned' });
  const plain = await db.createUser({ name: 'plain' });
  const stranger = await db.createUser({ name: 'stranger' });
  const group = await db.createGroup({ id: GROUP_ID, ownerId: owner.id, name: 'g', visibility: 'open' });
  await db.createGroupMembership({ groupId: group.id, userId: owner.id, status: 'active' });
  await db.createGroupMembership({ groupId: group.id, userId: banned.id, status: 'banned' });
  await db.createGroupMembership({ groupId: group.id, userId: plain.id, status: 'active' });
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.locals.calls = new CallService(new ConnectionManager(), () => db, { recover: false });
  app.use('/calls', callsRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const tokenFor = async (userId) => (await new SessionManager({ dbAdapter: db }).createSession(userId, {})).token;
  return { db, server, app, group, owner, banned, plain, stranger, tokenFor };
}

function base(server) {
  return `http://127.0.0.1:${server.address().port}`;
}

async function callApi(server, method, path, token, body) {
  const headers = { 'content-type': 'application/json', connection: 'close' };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${base(server)}${path}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) { /* ignore */ }
  return { status: res.status, text, json };
}

async function createGroupStage(ctx, token, extra = {}) {
  return callApi(ctx.server, 'POST', '/calls/stages', token, {
    name: 'stage', visibility: 'group', group_id: ctx.group.id, ...extra,
  });
}

async function stageSettings(ctx, stageId) {
  const space = await ctx.db.getSpaceById(stageId);
  return JSON.parse(space.stage_settings);
}

test('候補75: グループ禁止ユーザーはステージ作成の招待対象にできない', async (t) => {
  const ctx = await setup();
  t.after(() => { ctx.server.close(); ctx.app.locals.calls.dispose(); });
  const ownerToken = await ctx.tokenFor(ctx.owner.id);
  const res = await createGroupStage(ctx, ownerToken, { invite_ids: [ctx.banned.id] });
  assert.equal(res.status, 403, res.text);
  const speakerRes = await createGroupStage(ctx, ownerToken, { speaker_ids: [ctx.banned.id] });
  assert.equal(speakerRes.status, 403, speakerRes.text);
});

// 138（第100ラウンド）で、グループ限定ステージの招待・スピーカーは
// 現行のグループ所属が要るようになった。非メンバーの招待は禁止判定
// ではなく所属確認で弾く。旧仕様（201）を固定していた候補75の
// テストは、138の仕様へ更新する。
test('候補75/138: グループ非メンバーへの招待は所属確認で弾く', async (t) => {
  const ctx = await setup();
  t.after(() => { ctx.server.close(); ctx.app.locals.calls.dispose(); });
  const ownerToken = await ctx.tokenFor(ctx.owner.id);
  const res = await createGroupStage(ctx, ownerToken, { invite_ids: [ctx.stranger.id, ctx.plain.id] });
  assert.equal(res.status, 403, res.text);
  const speakerRes = await createGroupStage(ctx, ownerToken, { speaker_ids: [ctx.stranger.id] });
  assert.equal(speakerRes.status, 403, speakerRes.text);
});

test('候補75: 公開ステージではグループ禁止は招待を弾かない', async (t) => {
  const ctx = await setup();
  t.after(() => { ctx.server.close(); ctx.app.locals.calls.dispose(); });
  const ownerToken = await ctx.tokenFor(ctx.owner.id);
  const res = await callApi(ctx.server, 'POST', '/calls/stages', ownerToken, {
    name: 'stage', visibility: 'public', invite_ids: [ctx.banned.id],
  });
  assert.equal(res.status, 201, res.text);
});

test('候補75: グループ禁止ユーザーは PATCH の招待・スピーカー追加でも弾く', async (t) => {
  const ctx = await setup();
  t.after(() => { ctx.server.close(); ctx.app.locals.calls.dispose(); });
  const ownerToken = await ctx.tokenFor(ctx.owner.id);
  const created = await createGroupStage(ctx, ownerToken, { invite_ids: [ctx.plain.id] });
  assert.equal(created.status, 201, created.text);
  const stageId = created.json.stage.id;
  const inviteRes = await callApi(ctx.server, 'PATCH', `/calls/stages/${stageId}`, ownerToken, { invite_ids: [ctx.banned.id] });
  assert.equal(inviteRes.status, 403, inviteRes.text);
  const speakerRes = await callApi(ctx.server, 'PATCH', `/calls/stages/${stageId}`, ownerToken, { speaker_ids: [ctx.banned.id] });
  assert.equal(speakerRes.status, 403, speakerRes.text);
  const invites = await ctx.db.getNotifications(ctx.banned.id, 50, 0, {});
  assert.equal(invites.filter((n) => n.type === 'stage_invite').length, 0);
});

test('候補85: 終了済みステージへの PATCH は招待・スピーカー追加・設定変更を弾く', async (t) => {
  const ctx = await setup();
  t.after(() => { ctx.server.close(); ctx.app.locals.calls.dispose(); });
  const ownerToken = await ctx.tokenFor(ctx.owner.id);
  const created = await createGroupStage(ctx, ownerToken, {});
  assert.equal(created.status, 201, created.text);
  const stageId = created.json.stage.id;
  const ended = await callApi(ctx.server, 'PATCH', `/calls/stages/${stageId}`, ownerToken, { status: 'ended' });
  assert.equal(ended.status, 200, ended.text);
  const inviteRes = await callApi(ctx.server, 'PATCH', `/calls/stages/${stageId}`, ownerToken, { invite_ids: [ctx.plain.id] });
  assert.equal(inviteRes.status, 409, inviteRes.text);
  const speakerRes = await callApi(ctx.server, 'PATCH', `/calls/stages/${stageId}`, ownerToken, { speaker_ids: [ctx.plain.id] });
  assert.equal(speakerRes.status, 409, speakerRes.text);
  const guestRes = await callApi(ctx.server, 'PATCH', `/calls/stages/${stageId}`, ownerToken, { allow_guest_join: true });
  assert.equal(guestRes.status, 409, guestRes.text);
  const invites = await ctx.db.getNotifications(ctx.plain.id, 50, 0, {});
  assert.equal(invites.filter((n) => n.type === 'stage_invite').length, 0);
});

test('候補85: 終了済みステージへの status ended の再指定は冪等に通る', async (t) => {
  const ctx = await setup();
  t.after(() => { ctx.server.close(); ctx.app.locals.calls.dispose(); });
  const ownerToken = await ctx.tokenFor(ctx.owner.id);
  const created = await createGroupStage(ctx, ownerToken, {});
  assert.equal(created.status, 201, created.text);
  const stageId = created.json.stage.id;
  assert.equal((await callApi(ctx.server, 'PATCH', `/calls/stages/${stageId}`, ownerToken, { status: 'ended' })).status, 200);
  const again = await callApi(ctx.server, 'PATCH', `/calls/stages/${stageId}`, ownerToken, { status: 'ended' });
  assert.equal(again.status, 200, again.text);
});

test('候補76: 退出中のホストは GET 詳細でホスト扱いされず PATCH も弾かれるが再参加でホストに戻る', async (t) => {
  const ctx = await setup();
  t.after(() => { ctx.server.close(); ctx.app.locals.calls.dispose(); });
  const calls = ctx.app.locals.calls;
  const ownerToken = await ctx.tokenFor(ctx.owner.id);
  const created = await createGroupStage(ctx, ownerToken, {});
  assert.equal(created.status, 201, created.text);
  const stageId = created.json.stage.id;
  const hostSocket = fakeSocket();
  await calls.handle(hostSocket, ctx.owner.id, { type: 'call:join', kind: 'stage', id: stageId });
  assert.equal(sentOfType(hostSocket, 'call:joined')[0]?.role, 'host');
  await calls.handle(hostSocket, ctx.owner.id, { type: 'call:leave', kind: 'stage', id: stageId });
  await waitFor(async () => Boolean((await stageSettings(ctx, stageId)).host_absent_since));

  const detail = await callApi(ctx.server, 'GET', `/calls/stages/${stageId}`, ownerToken);
  assert.equal(detail.status, 200, detail.text);
  assert.equal(detail.json.role, 'audience');
  const patch = await callApi(ctx.server, 'PATCH', `/calls/stages/${stageId}`, ownerToken, { allow_guest_join: true });
  assert.equal(patch.status, 403, patch.text);

  const rejoinSocket = fakeSocket();
  await calls.handle(rejoinSocket, ctx.owner.id, { type: 'call:join', kind: 'stage', id: stageId });
  assert.equal(sentOfType(rejoinSocket, 'call:joined')[0]?.role, 'host');
  assert.equal((await stageSettings(ctx, stageId)).host_absent_since, null);
  const detailAfter = await callApi(ctx.server, 'GET', `/calls/stages/${stageId}`, ownerToken);
  assert.equal(detailAfter.json.role, 'host');
});

test('候補76: まだ参加していないホストは予定ステージの GET・PATCH でホスト扱いのまま', async (t) => {
  const ctx = await setup();
  t.after(() => { ctx.server.close(); ctx.app.locals.calls.dispose(); });
  const ownerToken = await ctx.tokenFor(ctx.owner.id);
  const created = await callApi(ctx.server, 'POST', '/calls/stages', ownerToken, {
    name: 'stage', visibility: 'group', group_id: ctx.group.id,
    scheduled_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
  });
  assert.equal(created.status, 201, created.text);
  const stageId = created.json.stage.id;
  const detail = await callApi(ctx.server, 'GET', `/calls/stages/${stageId}`, ownerToken);
  assert.equal(detail.json.role, 'host');
  const patch = await callApi(ctx.server, 'PATCH', `/calls/stages/${stageId}`, ownerToken, { allow_guest_join: true });
  assert.equal(patch.status, 200, patch.text);
});

test('候補83: kick したスピーカーを PATCH で再招待すると再参加できる', async (t) => {
  const ctx = await setup();
  t.after(() => { ctx.server.close(); ctx.app.locals.calls.dispose(); });
  const calls = ctx.app.locals.calls;
  const ownerToken = await ctx.tokenFor(ctx.owner.id);
  const created = await createGroupStage(ctx, ownerToken, { speaker_ids: [ctx.plain.id] });
  assert.equal(created.status, 201, created.text);
  const stageId = created.json.stage.id;
  const hostSocket = fakeSocket();
  const speakerSocket = fakeSocket();
  await calls.handle(hostSocket, ctx.owner.id, { type: 'call:join', kind: 'stage', id: stageId });
  await calls.handle(speakerSocket, ctx.plain.id, { type: 'call:join', kind: 'stage', id: stageId });
  assert.equal(sentOfType(speakerSocket, 'call:joined')[0]?.role, 'speaker');
  await calls.handle(hostSocket, ctx.owner.id, {
    type: 'call:moderate', kind: 'stage', id: stageId, action: 'kick', target: ctx.plain.id,
  });
  assert.equal(sentOfType(speakerSocket, 'call:kicked').length, 1);
  const rejoinBlocked = fakeSocket();
  await calls.handle(rejoinBlocked, ctx.plain.id, { type: 'call:join', kind: 'stage', id: stageId });
  assert.equal(sentOfType(rejoinBlocked, 'call:error').length, 1);

  const patch = await callApi(ctx.server, 'PATCH', `/calls/stages/${stageId}`, ownerToken, { speaker_ids: [ctx.plain.id] });
  assert.equal(patch.status, 200, patch.text);
  const rejoinSocket = fakeSocket();
  await calls.handle(rejoinSocket, ctx.plain.id, { type: 'call:join', kind: 'stage', id: stageId });
  assert.equal(sentOfType(rejoinSocket, 'call:joined')[0]?.role, 'speaker');
});

test('候補86: ゲスト追放は再起動後も同じ接続元からの再参加を弾く', async (t) => {
  const ctx = await setup();
  const calls = ctx.app.locals.calls;
  const ownerToken = await ctx.tokenFor(ctx.owner.id);
  const created = await callApi(ctx.server, 'POST', '/calls/stages', ownerToken, {
    name: 'stage', visibility: 'public', allow_guest_join: true,
  });
  assert.equal(created.status, 201, created.text);
  const stageId = created.json.stage.id;

  const sessionRes = await callApi(ctx.server, 'POST', `/calls/stages/${stageId}/guest-session`, null);
  assert.equal(sessionRes.status, 200, sessionRes.text);
  const guestId = sessionRes.json.guest_id;
  const hostSocket = fakeSocket();
  const guestSocket = fakeSocket();
  await calls.handle(hostSocket, ctx.owner.id, { type: 'call:join', kind: 'stage', id: stageId });
  await calls.handle(guestSocket, guestId, { type: 'call:join', kind: 'stage', id: stageId }, stageId);
  assert.equal(sentOfType(guestSocket, 'call:joined')[0]?.role, 'audience');
  await calls.handle(hostSocket, ctx.owner.id, {
    type: 'call:moderate', kind: 'stage', id: stageId, action: 'kick', target: guestId,
  });
  assert.equal(sentOfType(guestSocket, 'call:kicked').length, 1);
  const persisted = await stageSettings(ctx, stageId);
  const expectedKey = crypto.createHash('sha256').update(`${stageId}\n127.0.0.1`).digest('hex');
  assert.ok(Array.isArray(persisted.banned_guest_keys), '追放したゲストの接続元キーが保存される');
  assert.ok(persisted.banned_guest_keys.includes(expectedKey));

  // 再起動相当: ゲストセッションのプロセス内状態とルーターを読み直す。
  ctx.server.close();
  calls.dispose();
  for (const mod of ['../services/GuestCallSessionService', '../services/CallService', './calls']) {
    delete require.cache[require.resolve(mod)];
  }
  const freshCallsRouter = require('./calls');
  const freshCallService = require('../services/CallService');
  const freshConnectionManager = require('../services/realtime/ConnectionManager');
  const app2 = express();
  app2.use(express.json());
  app2.locals.dbAdapter = ctx.db;
  app2.locals.calls = new freshCallService.CallService(new freshConnectionManager(), () => ctx.db, { recover: false });
  app2.use('/calls', freshCallsRouter);
  const server2 = await new Promise((resolve) => {
    const s = app2.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => { server2.close(); app2.locals.calls.dispose(); });
  const retry = await callApi(server2, 'POST', `/calls/stages/${stageId}/guest-session`, null);
  assert.equal(retry.status, 403, retry.text);
});
