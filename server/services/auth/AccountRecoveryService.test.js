'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { AccountRecoveryService } = require('./AccountRecoveryService');

const HOUR = 60 * 60 * 1000;

// listAccountRecoveryRequestsToNotify の実アダプタと同じ条件（waiting・上限未達・
// 最終通知が締め切り以前）で絞るスタブ。mark は行へ反映する。
function makeDb({ markError = null } = {}) {
  const request = {
    id: 'r1', userId: 42, status: 'waiting', notifiedCount: 0, lastNotifiedAt: null,
  };
  const db = {
    request,
    async listDueAccountRecoveryRequests() { return []; },
    async listAccountRecoveryRequestsToNotify(cutoff, maxNotifications) {
      const max = Number(maxNotifications);
      if (Number.isFinite(max) && max > 0 && Number(request.notifiedCount || 0) >= max) return [];
      if (request.status !== 'waiting') return [];
      if (request.lastNotifiedAt && new Date(request.lastNotifiedAt).getTime() > new Date(cutoff).getTime()) return [];
      return [{ ...request }];
    },
    async markAccountRecoveryNotified(id, notifiedAt) {
      if (markError) throw markError;
      request.lastNotifiedAt = new Date(notifiedAt).toISOString();
      request.notifiedCount = Number(request.notifiedCount || 0) + 1;
    },
  };
  return db;
}

function makeService(db) {
  const service = new AccountRecoveryService({ db, config: {}, logger: { warn: () => {}, error: () => {} } });
  service.publishCount = 0;
  service.publishNotification = async () => { service.publishCount += 1; };
  return service;
}

// 送信後の記録が失敗すると次回巡回で再送されていた。再送されないことを固定する。
test('復旧通知は記録に失敗したら送らず、次回巡回でも二重通知にならない', async () => {
  const db = makeDb({ markError: new Error('record failed') });
  const service = makeService(db);
  const now = new Date();
  const first = await service.runCycle(now);
  const second = await service.runCycle(new Date(now.getTime() + 60 * 1000));
  assert.equal(service.publishCount, 0);
  assert.equal(first.notified, 0);
  assert.equal(second.notified, 0);
});

test('復旧通知は記録できたら1回だけ送られ、次の通知間隔まで再送されない', async () => {
  const db = makeDb();
  const service = makeService(db);
  const now = new Date();
  const first = await service.runCycle(now);
  assert.equal(first.notified, 1);
  assert.equal(service.publishCount, 1);
  assert.equal(db.request.notifiedCount, 1);

  // 1分後の巡回では通知間隔（既定24時間）に達していないため送らない。
  const second = await service.runCycle(new Date(now.getTime() + 60 * 1000));
  assert.equal(second.notified, 0);
  assert.equal(service.publishCount, 1);

  // 間隔を過ぎたら次の1回が送られ、上限（既定3回）に達したら止まる。
  const third = await service.runCycle(new Date(now.getTime() + 25 * HOUR));
  assert.equal(third.notified, 1);
  const fourth = await service.runCycle(new Date(now.getTime() + 50 * HOUR));
  assert.equal(fourth.notified, 1);
  const fifth = await service.runCycle(new Date(now.getTime() + 75 * HOUR));
  assert.equal(fifth.notified, 0);
  assert.equal(service.publishCount, 3);
});

// 記録の後に送信自体が失敗しても、巡回は止まらず例外にならない。
test('復旧通知の送信に失敗しても巡回は完了する', async () => {
  const db = makeDb();
  const service = makeService(db);
  service.publishNotification = async () => { throw new Error('send failed'); };
  const result = await service.runCycle(new Date());
  assert.equal(result.notified, 0);
  assert.equal(db.request.notifiedCount, 1);
});
