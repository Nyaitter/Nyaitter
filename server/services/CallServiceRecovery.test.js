'use strict';

// ステージ復旧スキャンで1件のスペースが決定的に失敗しても、残りのスペースの
// 復旧が止まらず、失敗したスペースだけ再試行間隔が空くことの回帰テスト。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { CallService } = require('./CallService');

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
