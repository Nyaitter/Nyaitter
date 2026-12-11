'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { startPollExpirationScheduler } = require('./PollExpirationScheduler');

// 投票者取得で失敗した投票が、その回の残りの投票の通知を止めず、
// フラグも立たないため次回に再試行されることを固定する。
test('投票者取得の失敗が後続の投票を止めず、失敗した投票は次回に残る', async () => {
  const marked = [];
  const notified = [];
  const polls = [
    { id: 1, post_id: 10, user_id: 100, title: '壊れる投票' },
    { id: 2, post_id: 20, user_id: 100, title: '正常な投票' },
  ];
  const db = {
    async getExpiredUnnotifiedPolls() {
      return polls.filter((poll) => !marked.includes(poll.id));
    },
    async getPollVoters(pollId) {
      if (pollId === 1) throw new Error('voters unavailable');
      return [100, 200];
    },
    async markPollClosedNotified(pollId) { marked.push(pollId); return true; },
    async getUserById(id) { return { id }; },
    async getPostById() { return null; },
    async isFollowing() { return false; },
    async createNotification(data) { notified.push(data); return data; },
  };
  const logger = { warn: () => {}, error: () => {}, log: () => {} };
  const scheduler = startPollExpirationScheduler(db, { autoStart: false, logger });
  await scheduler.run();
  scheduler.stop();

  // 正常な投票だけが通知済みになり、失敗した投票はフラグが立たない。
  assert.deepEqual(marked, [2]);
  assert.ok(notified.some((n) => Number(n.userId) === 200));
  assert.ok(!notified.some((n) => n.message?.includes('壊れる投票')));
});

test('期限切れ投票は同時実行数を絞って並行に処理される', async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const marked = [];
  const polls = Array.from({ length: 12 }, (_, i) => ({ id: i + 1, post_id: 100 + i, user_id: 1000 + i, title: `投票${i}` }));
  const db = {
    async getExpiredUnnotifiedPolls() { return polls.filter((poll) => !marked.includes(poll.id)); },
    async getPollVoters() {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 10));
      inFlight -= 1;
      return [];
    },
    async markPollClosedNotified(pollId) { marked.push(pollId); },
    async getUserById(id) { return { id }; },
    async getPostById() { return null; },
    async isFollowing() { return false; },
    async createNotification(data) { return data; },
  };
  const logger = { warn: () => {}, error: () => {}, log: () => {} };
  const scheduler = startPollExpirationScheduler(db, { autoStart: false, logger });
  await scheduler.run();
  scheduler.stop();
  assert.equal(marked.length, 12);
  assert.ok(maxInFlight > 1 && maxInFlight <= 5, `maxInFlight=${maxInFlight}`);
});

test('投票者はページ単位で取得して全員へ通知する', async () => {
  const marked = [];
  const notified = [];
  const requests = [];
  const allVoters = Array.from({ length: 1200 }, (_, i) => i + 1);
  const db = {
    async getExpiredUnnotifiedPolls() {
      return marked.length ? [] : [{ id: 1, post_id: 10, user_id: 9999 }];
    },
    async getPollVoters(pollId, { limit, offset }) {
      requests.push({ limit, offset });
      return allVoters.slice(offset, offset + limit);
    },
    async markPollClosedNotified(pollId) { marked.push(pollId); },
    async getUserById(id) { return { id }; },
    async getPostById() { return null; },
    async isFollowing() { return false; },
    async createNotification(data) { notified.push(data); return data; },
  };
  const logger = { warn: () => {}, error: () => {}, log: () => {} };
  const scheduler = startPollExpirationScheduler(db, { autoStart: false, logger });
  await scheduler.run();
  scheduler.stop();
  assert.deepEqual(requests, [
    { limit: 500, offset: 0 },
    { limit: 500, offset: 500 },
    { limit: 500, offset: 1000 },
  ]);
  assert.equal(notified.length, 1201);
});

test('ページ指定を受け付けない取得先でも通知は1回で終わる', async () => {
  for (const voterCount of [500, 1200]) {
    const marked = [];
    const notified = [];
    let requests = 0;
    const allVoters = Array.from({ length: voterCount }, (_, i) => i + 1);
    const db = {
      async getExpiredUnnotifiedPolls() {
        return marked.length ? [] : [{ id: 1, post_id: 10, user_id: 9999 }];
      },
      async getPollVoters() {
        requests += 1;
        return allVoters;
      },
      async markPollClosedNotified(pollId) { marked.push(pollId); },
      async getUserById(id) { return { id }; },
      async getPostById() { return null; },
      async isFollowing() { return false; },
      async createNotification(data) { notified.push(data); return data; },
    };
    const logger = { warn: () => {}, error: () => {}, log: () => {} };
    const scheduler = startPollExpirationScheduler(db, { autoStart: false, logger });
    await scheduler.run();
    scheduler.stop();
    assert.equal(notified.length, voterCount + 1);
    assert.ok(requests <= 2, `requests=${requests}`);
  }
});
