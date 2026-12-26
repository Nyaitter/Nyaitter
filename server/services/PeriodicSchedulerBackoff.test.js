'use strict';

// 対象が無い周期が続く定期処理が、固定間隔で空振りを繰り返さず
// 間隔を伸ばし、処理したら基本間隔に戻ることの回帰テスト。

const assert = require('node:assert/strict');
const { test } = require('node:test');

const { startAccountRecoveryScheduler } = require('./AccountRecoveryScheduler');
const { startConnectInstanceSweeper } = require('./ConnectInstanceSweeper');
const { startPostExtractionSweep } = require('./PostKeywordBackfillService');
const { startPollExpirationScheduler } = require('./PollExpirationScheduler');
const { startModerationAssignmentScheduler } = require('./ModerationAssignmentScheduler');

const logger = { log() {}, error() {} };

function fakeTimers() {
  const timers = [];
  return {
    timers,
    setTimer(fn, delay) {
      const handle = { fn, delay, unref() {} };
      timers.push(handle);
      return handle;
    },
    clearTimer(handle) {
      const index = timers.indexOf(handle);
      if (index >= 0) timers.splice(index, 1);
    },
  };
}

async function flush() {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
}

// 予定されたタイマーを発火させ、次にスケジュールされた遅延を返す。
async function fireNext(timers) {
  assert.equal(timers.length, 1, 'expected exactly one scheduled timer');
  const handle = timers.splice(0, 1)[0];
  handle.fn();
  await flush();
  assert.equal(timers.length, 1, 'expected a follow-up timer to be scheduled');
  return timers[0].delay;
}

// 現在スケジュールされているタイマーの遅延を返す。
function scheduledDelay(timers) {
  assert.equal(timers.length, 1, 'expected exactly one scheduled timer');
  return timers[0].delay;
}

test('アカウント復旧スケジューラは空振りで間隔を伸ばし、処理で戻す', async () => {
  const { timers, setTimer, clearTimer } = fakeTimers();
  let result = { approved: 0, notified: 0 };
  const service = { async runCycle() { return result; } };
  const scheduler = startAccountRecoveryScheduler({}, service, {
    intervalMs: 1000, maxIntervalMs: 8000, logger, setTimer, clearTimer,
  });
  await flush();
  assert.equal(scheduledDelay(timers), 2000);
  assert.equal(await fireNext(timers), 4000);
  assert.equal(await fireNext(timers), 8000);
  assert.equal(await fireNext(timers), 8000, '上限を超えて伸び続けない');
  result = { approved: 1, notified: 0 };
  assert.equal(await fireNext(timers), 1000, '処理したら基本間隔に戻る');
  scheduler.stop();
  assert.equal(timers.length, 0);
});

test('アカウント復旧スケジューラは失敗でも間隔を伸ばす', async () => {
  const { timers, setTimer, clearTimer } = fakeTimers();
  const service = { async runCycle() { throw new Error('db down'); } };
  const scheduler = startAccountRecoveryScheduler({}, service, {
    intervalMs: 1000, maxIntervalMs: 8000, logger, setTimer, clearTimer,
  });
  await flush();
  assert.equal(scheduledDelay(timers), 2000);
  assert.equal(await fireNext(timers), 4000);
  scheduler.stop();
});

test('Connect 空インスタンス掃除は削除なしで間隔を伸ばし、削除で戻す', async () => {
  const { timers, setTimer, clearTimer } = fakeTimers();
  let deleted = 0;
  const db = { async deleteEmptyConnectInstancesBefore() { return deleted; } };
  const sweeper = startConnectInstanceSweeper(db, {
    intervalMs: 1000, maxIntervalMs: 4000, logger, setTimer, clearTimer,
  });
  await flush();
  assert.equal(scheduledDelay(timers), 2000);
  assert.equal(await fireNext(timers), 4000);
  assert.equal(await fireNext(timers), 4000, '上限を超えて伸び続けない');
  deleted = 3;
  assert.equal(await fireNext(timers), 1000, '削除したら基本間隔に戻る');
  sweeper.stop();
  assert.equal(timers.length, 0);
});

test('抽出スイープは対象なしで間隔を伸ばし、投入で戻す', async () => {
  const { timers, setTimer, clearTimer } = fakeTimers();
  let enqueued = 0;
  const service = { async sweep() { return enqueued; } };
  const sweep = startPostExtractionSweep(service, {}, {
    intervalMs: 1000, maxIntervalMs: 4000, logger, setTimer, clearTimer,
  });
  await flush();
  assert.equal(scheduledDelay(timers), 2000);
  assert.equal(await fireNext(timers), 4000);
  enqueued = 5;
  assert.equal(await fireNext(timers), 1000, '投入したら基本間隔に戻る');
  sweep.stop();
  assert.equal(timers.length, 0);
});

test('投票期限スケジューラは期限切れなしで間隔を伸ばし、処理で戻す', async () => {
  const { timers, setTimer, clearTimer } = fakeTimers();
  let polls = [];
  const db = {
    async getExpiredUnnotifiedPolls() { return polls; },
    async getPollVoters() { return []; },
    async markPollClosedNotified() {},
    async getUserById(id) { return { id }; },
    async getPostById() { return null; },
  };
  const scheduler = startPollExpirationScheduler(db, {
    intervalMs: 1000, maxIntervalMs: 4000, logger, setTimer, clearTimer,
  });
  await flush();
  assert.equal(scheduledDelay(timers), 2000);
  assert.equal(await fireNext(timers), 4000);
  assert.equal(await fireNext(timers), 4000, '上限を超えて伸び続けない');
  polls = [{ id: 1, post_id: 10, user_id: 100, title: '投票' }];
  assert.equal(await fireNext(timers), 1000, '処理したら基本間隔に戻る');
  scheduler.stop();
  assert.equal(timers.length, 0);
});

test('モデレーション割当スケジューラは割当なしで間隔を伸ばし、割当で戻す', async () => {
  const { timers, setTimer, clearTimer } = fakeTimers();
  let assigned = [];
  const service = { async runAssignmentSweep() { return assigned; } };
  const scheduler = startModerationAssignmentScheduler(service, {
    intervalMs: 1000, maxIntervalMs: 4000, logger, setTimer, clearTimer,
  });
  await flush();
  assert.equal(scheduledDelay(timers), 2000);
  assert.equal(await fireNext(timers), 4000);
  assigned = [{ id: 1 }];
  assert.equal(await fireNext(timers), 1000, '割り当てたら基本間隔に戻る');
  scheduler.stop();
  assert.equal(timers.length, 0);
});

test('抽出スイープは失敗でも間隔を伸ばす', async () => {
  const { timers, setTimer, clearTimer } = fakeTimers();
  const service = { async sweep() { throw new Error('db down'); } };
  const sweep = startPostExtractionSweep(service, {}, {
    intervalMs: 1000, maxIntervalMs: 4000, logger, setTimer, clearTimer,
  });
  await flush();
  assert.equal(scheduledDelay(timers), 2000);
  sweep.stop();
});

test('抽出スイープは初回遅延を指定すると即時実行しない', async () => {
  const { timers, setTimer, clearTimer } = fakeTimers();
  let sweeps = 0;
  const service = { async sweep() { sweeps += 1; return 0; } };
  const sweep = startPostExtractionSweep(service, {}, {
    intervalMs: 1000, maxIntervalMs: 4000, initialDelayMs: 60000, logger, setTimer, clearTimer,
  });
  await flush();
  assert.equal(sweeps, 0);
  assert.equal(scheduledDelay(timers), 60000);
  assert.equal(await fireNext(timers), 2000);
  assert.equal(sweeps, 1);
  sweep.stop();
  assert.equal(timers.length, 0);
});

test('バックオフ中の重複実行を防ぎ、処理中に停止したらタイマーを戻さない', async (t) => {
  const { timers, setTimer, clearTimer } = fakeTimers();
  const { promise, resolve } = Promise.withResolvers();
  let calls = 0;
  const sweeper = startConnectInstanceSweeper({
    async deleteEmptyConnectInstancesBefore() {
      calls += 1;
      return promise;
    },
  }, { logger, setTimer, clearTimer });
  t.after(() => sweeper.stop());

  assert.equal(calls, 1);
  await sweeper.run();
  assert.equal(calls, 1);
  assert.equal(timers.length, 0);

  sweeper.stop();
  resolve(0);
  await flush();
  assert.equal(timers.length, 0);
  await sweeper.run();
  assert.equal(calls, 2);
  assert.equal(timers.length, 0);
});

test('バックオフの自動起動を無効にすると手動実行後もタイマーを作らない', async (t) => {
  const { timers, setTimer, clearTimer } = fakeTimers();
  let calls = 0;
  const sweep = startPostExtractionSweep({
    async sweep() { calls += 1; return 0; },
  }, {}, { autoStart: false, logger, setTimer, clearTimer });
  t.after(() => sweep.stop());

  assert.equal(calls, 0);
  assert.equal(timers.length, 0);
  await sweep.run();
  assert.equal(calls, 1);
  assert.equal(timers.length, 0);
});
