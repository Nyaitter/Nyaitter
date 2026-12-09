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
