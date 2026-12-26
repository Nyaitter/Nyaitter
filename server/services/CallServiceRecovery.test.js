'use strict';

// ステージ復旧スキャンで1件のスペースが決定的に失敗しても、残りのスペースの
// 復旧が止まらず、失敗したスペースだけ再試行間隔が空くことの回帰テスト。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { CallService } = require('./CallService');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');

const POISON = 1;

function stageSpace(id, past, future) {
  return {
    id, name: `stage-${id}`, owner_id: 10, ownerId: 10, visibility: 'public',
    stage_settings: JSON.stringify({
      version: 1, status: 'live', host_joined_at: past,
      host_absent_since: past, host_absence_deadline: future, speaker_ids: [],
    }),
  };
}

function setup() {
  const future = new Date(Date.now() + 10 * 60 * 1000).toISOString();
  const past = new Date(Date.now() - 60 * 1000).toISOString();
  const spaces = [stageSpace(1, past, future), stageSpace(2, past, future), stageSpace(3, past, future)];
  const getCalls = [];
  const db = {
    async listSpaces({ limit, offset }) { return spaces.slice(offset, offset + limit); },
    async getSpaceById(id) {
      getCalls.push(Number(id));
      if (Number(id) === POISON) throw new Error('deterministic failure');
      return spaces.find((s) => s.id === Number(id));
    },
    async updateSpace(id, fields) { return { ...spaces.find((s) => s.id === Number(id)), ...fields }; },
  };
  const timers = [];
  const clock = { nowMs: Date.now() };
  const svc = new CallService(null, () => db, {
    now: () => clock.nowMs,
    setTimer: (fn, delay) => { const h = { fn, delay, unref() {} }; timers.push(h); return h; },
    clearTimer: () => {},
  });
  return { svc, timers, getCalls, clock };
}

function takeTimer(timers, pred) {
  const idx = timers.findIndex(pred);
  assert.ok(idx >= 0, 'expected timer not found');
  return timers.splice(idx, 1)[0];
}

test('復旧スキャンは失敗するスペースがあっても後続のスペースを復旧する', async (t) => {
  const { svc, timers, getCalls, clock } = setup();
  t.after(() => svc.dispose());
  const origError = console.error;
  console.error = () => {};
  try {
    // 初回復旧（遅延0）
    await takeTimer(timers, (h) => h.delay === 0).fn();
    assert.deepEqual([...new Set(getCalls)].sort((a, b) => a - b), [1, 2, 3]);

    // 1回目の失敗は30秒後に再試行される
    await takeTimer(timers, (h) => h.delay === 30000).fn();
    assert.equal(getCalls.filter((id) => id === POISON).length, 2);
    assert.ok(getCalls.filter((id) => id === 2).length >= 2);

    // 2回連続で失敗したスペースは1時間後まで後回しになり、30秒間隔の再試行は残らない
    assert.ok(!timers.some((h) => h.delay === 30000), '30秒再試行が残っている');
    const deferred = takeTimer(timers, (h) => h.delay > 30 * 60 * 1000);
    const before = getCalls.filter((id) => id === POISON).length;
    clock.nowMs += 61 * 60 * 1000;
    await deferred.fn();
    // 後回し明けには再試行され、後続も通常どおり処理される
    assert.equal(getCalls.filter((id) => id === POISON).length, before + 1);
    assert.ok(getCalls.filter((id) => id === 3).length >= 2);
  } finally {
    console.error = origError;
  }
});

async function dmCallFixture(t) {
  const db = new InMemoryAdapter();
  const users = await Promise.all(['caller', 'answer', 'decline', 'pending'].map(name => db.createUser({ name })));
  const dm = await db.createGroupDm({ hostId: users[0].id, member: users.map(user => user.id), title: 'call' });
  const events = [];
  const realtime = { sendToUsers() {}, async publishDmUnreadCount() {}, sendToUser(id, event) { events.push({ id, event }); } };
  const service = new CallService(realtime, () => db, { recover: false });
  t.after(() => service.dispose());
  const entries = users.map(({ id }) => ({ id, socket: { readyState: 1, bufferedAmount: 0, received: [], send(data) { this.received.push(JSON.parse(data)); }, close() {} } }));
  const send = (entry, type, fields) => service.handle(entry.socket, entry.id, { type, kind: 'dm', id: dm.id, ...fields });
  await send(entries[0], 'call:join');
  const key = `dm:${dm.id}`;
  const invites = new Map(service.dmCallSessions.get(key).invites);
  assert.equal(invites.size, 3);
  return { db, entries, events, key, invites, send, service };
}

test('招待は通知の宛先本人が閉じ、応答、拒否、発信取消で終了通知が届く', async (t) => {
  const { entries: [caller, answer, decline, pending], events, invites, send } = await dmCallFixture(t);
  const closed = () => events.filter(record => record.event.type === 'call:invite-closed').map(({ id, event }) => [id, event.notification_id]);
  await send(decline, 'call:decline', { notification_id: invites.get(answer.id) });
  assert.deepEqual(closed(), []);
  await send(decline, 'call:decline', { notification_id: invites.get(decline.id) });
  await send(decline, 'call:decline', { notification_id: invites.get(decline.id) });
  assert.equal(caller.socket.received.filter(event => event.type === 'call:declined').length, 1);
  await send(answer, 'call:join', { require_active: true, notification_id: invites.get(answer.id) });
  assert.equal(answer.socket.received.filter(event => event.type === 'call:joined').length, 1);
  await send(answer, 'call:leave');
  await send(caller, 'call:leave');
  assert.deepEqual(closed(), [decline, answer, pending].map(({ id }) => [id, invites.get(id)]));
});

test('発信取消と最終権限確認が競合しても着信から空の部屋を再開しない', { timeout: 3000 }, async (t) => {
  const { db, entries: [caller, answer], key, invites, send, service } = await dmCallFixture(t);
  const original = db.getGroupDmWindowMeta.bind(db);
  let calls = 0;
  let unblock;
  let reached;
  const barrier = new Promise(resolve => { unblock = resolve; });
  const rechecking = new Promise(resolve => { reached = resolve; });
  db.getGroupDmWindowMeta = async (...args) => {
    if (++calls === 2) {
      reached();
      await barrier;
    }
    return original(...args);
  };
  const accepting = send(answer, 'call:join', { require_active: true, notification_id: invites.get(answer.id) });
  try {
    await rechecking;
    await send(caller, 'call:leave');
  } finally {
    unblock();
  }
  await accepting;
  assert.equal(answer.socket.received.some(event => event.type === 'call:joined'), false);
  assert.equal(answer.socket.received.at(-1)?.type, 'call:error');
  assert.equal(service.rooms.has(key), false);
});
