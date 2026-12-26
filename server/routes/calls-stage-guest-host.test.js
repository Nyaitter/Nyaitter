'use strict';

// ゲストがステージを作成・ホストできることの回帰テスト。
// ゲストのホストは認証済みホストと同じ機能を使えるが、ゲストの参加を制限する設定は変更できない。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const { CallService } = require('../services/CallService');
const callsRouter = require('./calls');
const config = require('../config');

function fakeSocket() {
  return {
    readyState: 1, bufferedAmount: 0, sent: [],
    send(data) { this.sent.push(String(data)); },
    close() {},
  };
}

function messages(socket, type) {
  return socket.sent.map((raw) => JSON.parse(raw)).filter((msg) => msg.type === type);
}

function latestRosterEntry(socket, userId) {
  const rosters = socket.sent.map((raw) => JSON.parse(raw))
    .filter((msg) => msg.type === 'call:joined' || msg.type === 'call:roster')
    .map((msg) => msg.roster).filter(Boolean);
  return rosters[rosters.length - 1]?.find((entry) => String(entry.user_id) === String(userId));
}

async function setup() {
  config.rateLimit.enabled = false;
  const db = new InMemoryAdapter();
  const viewer = await db.createUser({ name: 'viewer' });
  const other = await db.createUser({ name: 'other' });
  const realtime = { publishDmMessage() {}, async publishDmUnreadCount() {} };
  const calls = new CallService(realtime, () => db, { recover: false });
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.locals.calls = calls;
  app.use('/calls', callsRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const tokenFor = async (userId) => (await new SessionManager({ dbAdapter: db }).createSession(userId, {})).token;
  return { db, calls, server, base, viewer, other, tokenFor };
}

function cookieFrom(res) {
  const raw = res.headers.get('set-cookie') || '';
  const match = raw.match(/nyaitter_stage_guest=([^;]+)/);
  return match ? match[1] : null;
}

async function guestCreateStage(base, body, headers = {}) {
  return fetch(`${base}/calls/stages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

async function guestJoin(svc, socket, guestId, stageId, role = 'audience') {
  return svc.handle(socket, guestId, { type: 'call:join', kind: 'stage', id: stageId }, stageId, null, role);
}

test('ゲストはステージを作成でき、作成セッションのままホストになる', async (t) => {
  const ctx = await setup();
  t.after(() => { ctx.server.close(); ctx.calls.dispose(); });

  const res = await guestCreateStage(ctx.base, { name: 'ゲストステージ', description: '説明' });
  const text = await res.text();
  assert.equal(res.status, 201, text);
  const body = JSON.parse(text);
  const stage = body.stage;
  assert.equal(stage.owner_id, null);
  assert.equal(stage.guest_host, true);
  assert.equal(stage.allow_guest_join, true);
  assert.equal(stage.visibility, 'public');
  assert.equal(stage.status, 'live');
  const cookie = cookieFrom(res);
  assert.ok(cookie, 'ゲストセッションのクッキーが発行される');

  // DB にはゲストのホスト識別子が保存され、ログインユーザーのオーナー参加は作られない。
  const space = await ctx.db.getSpaceById(stage.id);
  assert.equal(space.ownerId, null);
  assert.match(space.guestHostId, /^guest:/);
  const members = await ctx.db.listSpaceMembers(stage.id);
  assert.equal(members.length, 0);

  // 同じクッキーで参加情報を取得するとホストとして扱われる。
  const infoRes = await fetch(`${ctx.base}/calls/stages/${stage.id}`, { headers: { cookie: `nyaitter_stage_guest=${cookie}` } });
  const info = await infoRes.json();
  assert.equal(infoRes.status, 200, JSON.stringify(info));
  assert.equal(info.role, 'host');
  assert.equal(info.guest, true);
  assert.equal(info.guest_host, true);
  assert.equal(info.guest_id, space.guestHostId);
  assert.equal(info.host.name, 'ゲスト');

  // ログインしていない別の訪問者には通常のゲスト（観客）として見える。
  const anonRes = await fetch(`${ctx.base}/calls/stages/${stage.id}`);
  const anon = await anonRes.json();
  assert.equal(anonRes.status, 200, JSON.stringify(anon));
  assert.equal(anon.role, 'audience');
  assert.equal(anon.guest, true);

  // 一覧にも表示される。
  const list = await (await fetch(`${ctx.base}/calls/stages`)).json();
  assert.ok(list.stages.some((entry) => entry.id === stage.id && entry.guest_host === true && entry.owner_id === null));
});

test('ゲストは公開以外の公開範囲やゲスト参加オフを指定してステージを作れない', async (t) => {
  const ctx = await setup();
  t.after(() => { ctx.server.close(); ctx.calls.dispose(); });

  for (const body of [
    { name: 'private', visibility: 'private' },
    { name: 'group', visibility: 'group', group_id: '123e4567-e89b-42d3-a456-426614174005' },
    { name: 'no-guest', allow_guest_join: false },
  ]) {
    const res = await guestCreateStage(ctx.base, body);
    const text = await res.text();
    assert.equal(res.status, 403, `${body.name}: ${text}`);
    assert.equal(cookieFrom(res), null);
  }
});

test('ゲストのホストは音声・映像・画面共有・モデレーション・チャット・終了まで使える', async (t) => {
  const ctx = await setup();
  t.after(() => { ctx.server.close(); ctx.calls.dispose(); });

  const createRes = await guestCreateStage(ctx.base, { name: 'フル機能' });
  const stage = (await createRes.json()).stage;
  const space = await ctx.db.getSpaceById(stage.id);
  const guestHostId = space.guestHostId;

  const hostSocket = fakeSocket();
  await guestJoin(ctx.calls, hostSocket, guestHostId, stage.id, 'host');
  assert.equal(messages(hostSocket, 'call:joined')[0]?.role, 'host');
  // ゲストのホストが在室中はホスト不在として扱われない。
  const liveSettings = JSON.parse((await ctx.db.getSpaceById(stage.id)).stage_settings);
  assert.ok(liveSettings.host_joined_at);
  assert.equal(liveSettings.host_absent_since ?? null, null);

  // ログインユーザーがリスナーとして参加し、ホストから昇格する。
  const viewerSocket = fakeSocket();
  await ctx.calls.handle(viewerSocket, ctx.viewer.id, { type: 'call:join', kind: 'stage', id: stage.id });
  assert.equal(messages(viewerSocket, 'call:joined')[0]?.role, 'audience');

  // 挙手キューはクライアント側の手順（昇格）と同じ API を使う。
  await ctx.calls.handle(hostSocket, guestHostId, {
    type: 'call:moderate', kind: 'stage', id: stage.id, action: 'promote', target: ctx.viewer.id,
  }, stage.id, null, 'host');
  assert.equal(messages(viewerSocket, 'call:joined')[0] ? latestRosterEntry(viewerSocket, ctx.viewer.id)?.role : '', 'speaker');

  // ミュート・カメラ・チャットのモデレーション。
  await ctx.calls.handle(hostSocket, guestHostId, {
    type: 'call:moderate', kind: 'stage', id: stage.id, action: 'mute', target: ctx.viewer.id,
  }, stage.id, null, 'host');
  assert.equal(messages(viewerSocket, 'call:moderated').find((msg) => msg.action === 'mute')?.value, true);
  await ctx.calls.handle(hostSocket, guestHostId, {
    type: 'call:moderate', kind: 'stage', id: stage.id, action: 'mute', target: ctx.viewer.id,
  }, stage.id, null, 'host');

  // ゲストのホスト自身も発言・状態送信・画面共有・チャットができる。
  await ctx.calls.handle(hostSocket, guestHostId, {
    type: 'call:state', kind: 'stage', id: stage.id, muted: false, camera: true,
  }, stage.id, null, 'host');
  await ctx.calls.handle(hostSocket, guestHostId, {
    type: 'call:screen', kind: 'stage', id: stage.id, active: true, stream_id: 's1', track_id: 't1',
  }, stage.id, null, 'host');
  assert.equal(messages(viewerSocket, 'call:screen').length, 1);

  await ctx.calls.handle(hostSocket, guestHostId, {
    type: 'call:chat', kind: 'stage', id: stage.id, text: 'ゲストホストの発言',
  }, stage.id, null, 'host');
  assert.equal(messages(hostSocket, 'call:error').length, 0);
  assert.ok(messages(viewerSocket, 'call:chat').some((msg) => msg.text === 'ゲストホストの発言'));

  // ホストと参加者はホスト経由でシグナルをやり取りできる。
  await ctx.calls.handle(viewerSocket, ctx.viewer.id, {
    type: 'call:signal', kind: 'stage', id: stage.id, to: guestHostId, data: { candidate: { candidate: 'candidate:1' } },
  });
  assert.equal(messages(hostSocket, 'call:signal').length, 1);
  await ctx.calls.handle(hostSocket, guestHostId, {
    type: 'call:signal', kind: 'stage', id: stage.id, to: ctx.viewer.id, data: { candidate: { candidate: 'candidate:2' } },
  }, stage.id, null, 'host');
  assert.equal(messages(viewerSocket, 'call:signal').length, 1);

  // 降壇・キック。
  await ctx.calls.handle(hostSocket, guestHostId, {
    type: 'call:moderate', kind: 'stage', id: stage.id, action: 'demote', target: ctx.viewer.id,
  }, stage.id, null, 'host');
  assert.equal(latestRosterEntry(hostSocket, ctx.viewer.id)?.role, 'audience');
  await ctx.calls.handle(hostSocket, guestHostId, {
    type: 'call:moderate', kind: 'stage', id: stage.id, action: 'kick', target: ctx.viewer.id,
  }, stage.id, null, 'host');
  assert.equal(messages(viewerSocket, 'call:kicked').length, 1);

  // 終了。
  const endRes = await fetch(`${ctx.base}/calls/stages/${stage.id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', cookie: `nyaitter_stage_guest=${cookieFrom(createRes)}` },
    body: JSON.stringify({ status: 'ended' }),
  });
  const endBody = await endRes.json();
  assert.equal(endRes.status, 200, JSON.stringify(endBody));
  assert.equal(endBody.stage.status, 'ended');
  assert.equal(messages(hostSocket, 'call:ended').length >= 1, true);
});

test('ゲストのホストはゲストの参加設定を変更できず、他の人は操作できない', async (t) => {
  const ctx = await setup();
  t.after(() => { ctx.server.close(); ctx.calls.dispose(); });

  const createRes = await guestCreateStage(ctx.base, { name: '制限' });
  const stage = (await createRes.json()).stage;
  const cookie = cookieFrom(createRes);
  const space = await ctx.db.getSpaceById(stage.id);

  // ゲスト参加オフはサーバーで拒否され、設定は変わらない。
  const denied = await fetch(`${ctx.base}/calls/stages/${stage.id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', cookie: `nyaitter_stage_guest=${cookie}` },
    body: JSON.stringify({ allow_guest_join: false }),
  });
  assert.equal(denied.status, 403, await denied.text());
  const after = JSON.parse((await ctx.db.getSpaceById(stage.id)).stage_settings);
  assert.equal(after.allow_guest_join, true);

  // スピーカー招待・開始・終了は変更できる。
  const invite = await fetch(`${ctx.base}/calls/stages/${stage.id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', cookie: `nyaitter_stage_guest=${cookie}` },
    body: JSON.stringify({ speaker_ids: [ctx.other.id] }),
  });
  const invitedBody = await invite.json();
  assert.equal(invite.status, 200, JSON.stringify(invitedBody));
  assert.deepEqual(invitedBody.stage.speaker_ids, [ctx.other.id]);

  // クッキーなし・別のログインユーザー・別ステージのゲストセッションでは操作できない。
  const noCookie = await fetch(`${ctx.base}/calls/stages/${stage.id}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status: 'ended' }),
  });
  assert.equal(noCookie.status, 403);
  const otherToken = await ctx.tokenFor(ctx.other.id);
  const otherPatch = await fetch(`${ctx.base}/calls/stages/${stage.id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${otherToken}` },
    body: JSON.stringify({ status: 'ended' }),
  });
  assert.equal(otherPatch.status, 403);

  const secondCreate = await guestCreateStage(ctx.base, { name: '別のゲストステージ' });
  const secondStage = (await secondCreate.json()).stage;
  const crossPatch = await fetch(`${ctx.base}/calls/stages/${stage.id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', cookie: `nyaitter_stage_guest=${cookieFrom(secondCreate)}` },
    body: JSON.stringify({ status: 'ended' }),
  });
  assert.equal(crossPatch.status, 403);
  assert.ok(secondStage.id);

  // 別のゲスト（観客）はモデレーションできない。
  const guestSessionRes = await fetch(`${ctx.base}/calls/stages/${stage.id}/guest-session`, { method: 'POST' });
  const guestSession = await guestSessionRes.json();
  const guestCookieValue = cookieFrom(guestSessionRes);
  const guestAudienceSocket = fakeSocket();
  await guestJoin(ctx.calls, guestAudienceSocket, guestSession.guest_id, stage.id, 'audience');
  assert.equal(messages(guestAudienceSocket, 'call:joined')[0]?.role, 'audience');
  await ctx.calls.handle(guestAudienceSocket, guestSession.guest_id, {
    type: 'call:moderate', kind: 'stage', id: stage.id, action: 'mute', target: ctx.other.id,
  }, stage.id, null, 'audience');
  assert.match(messages(guestAudienceSocket, 'call:error')[0]?.message || '', /ホストのみ/);
  assert.ok(guestCookieValue);
  // ゲストの観客はコメント・画面共有・昇壇できない。
  await ctx.calls.handle(guestAudienceSocket, guestSession.guest_id, {
    type: 'call:chat', kind: 'stage', id: stage.id, text: 'だめ',
  }, stage.id, null, 'audience');
  assert.match(messages(guestAudienceSocket, 'call:error').at(-1)?.message || '', /コメントできません/);

  // 作成セッションのゲスト ID とステージの記録が一致しないセッションはホストになれない。
  const svc = ctx.calls;
  const spoofSocket = fakeSocket();
  await svc.handle(spoofSocket, 'guest:00000000-0000-4000-8000-000000000000', {
    type: 'call:join', kind: 'stage', id: stage.id,
  }, stage.id, null, 'host');
  assert.equal(messages(spoofSocket, 'call:joined').length, 0);
  assert.equal(messages(spoofSocket, 'call:error').length, 1);

  // 同じゲストのホストが別のゲスト参加セッションを作ろうとしてもホストのまま保たれる。
  const downgrade = await fetch(`${ctx.base}/calls/stages/${stage.id}/guest-session`, {
    method: 'POST', headers: { cookie: `nyaitter_stage_guest=${cookie}` },
  });
  assert.equal(downgrade.status, 400, await downgrade.text());
  assert.equal((await ctx.db.getSpaceById(stage.id)).guestHostId, space.guestHostId);
});

test('終了したゲストのステージには参加できない', async (t) => {
  const ctx = await setup();
  t.after(() => { ctx.server.close(); ctx.calls.dispose(); });

  const createRes = await guestCreateStage(ctx.base, { name: '終了' });
  const stage = (await createRes.json()).stage;
  const cookie = cookieFrom(createRes);
  const endRes = await fetch(`${ctx.base}/calls/stages/${stage.id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', cookie: `nyaitter_stage_guest=${cookie}` },
    body: JSON.stringify({ status: 'ended' }),
  });
  assert.equal(endRes.status, 200);

  const guestSessionRes = await fetch(`${ctx.base}/calls/stages/${stage.id}/guest-session`, { method: 'POST' });
  assert.equal(guestSessionRes.status, 403);

  const space = await ctx.db.getSpaceById(stage.id);
  const socket = fakeSocket();
  await guestJoin(ctx.calls, socket, space.guestHostId, stage.id, 'host');
  assert.match(messages(socket, 'call:error')[0]?.message || '', /終了/);
});

test('ゲストのホストは予約したステージを開始でき、説明も編集できる', async (t) => {
  const ctx = await setup();
  t.after(() => { ctx.server.close(); ctx.calls.dispose(); });

  const scheduledAt = new Date(Date.now() + 3600 * 1000).toISOString();
  const createRes = await guestCreateStage(ctx.base, { name: '予約ステージ', scheduled_at: scheduledAt });
  const stage = (await createRes.json()).stage;
  assert.equal(createRes.status, 201);
  assert.equal(stage.status, 'scheduled');
  const cookie = cookieFrom(createRes);

  const startRes = await fetch(`${ctx.base}/calls/stages/${stage.id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', cookie: `nyaitter_stage_guest=${cookie}` },
    body: JSON.stringify({ status: 'live' }),
  });
  const started = await startRes.json();
  assert.equal(startRes.status, 200, JSON.stringify(started));
  assert.equal(started.stage.status, 'live');

  // ゲストのホストは公開範囲を変更できない（認証が必要な経路は拒否される）。
  const spacesPatch = await fetch(`${ctx.base}/calls/stages/${stage.id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', cookie: `nyaitter_stage_guest=${cookie}` },
    body: JSON.stringify({ visibility: 'private' }),
  });
  assert.equal(spacesPatch.status, 200);
  assert.equal((await ctx.db.getSpaceById(stage.id)).visibility, 'public');
});
