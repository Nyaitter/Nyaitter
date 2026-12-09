'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const PostEventOutbox = require('./PostEventOutbox');

// 決定的に失敗するイベントは上限回数で終端 failed になり、
// それ以上ハンドラが呼ばれないことを固定する。
test('失敗し続けるイベントは上限で終端し、再試行が止まる', async () => {
  const event = {
    id: '1', event_type: 'post_created', post_id: 1, attempts: 0, status: 'pending', available_at: new Date(0).toISOString(),
  };
  const db = {
    async claimPostEvents(limit) {
      if (event.status !== 'pending') return [];
      if (new Date(event.available_at).getTime() > Date.now()) return [];
      event.attempts += 1;
      return [{ ...event }];
    },
    async completePostEvent() { event.status = 'completed'; return true; },
    async failPostEvent(id, error, retryAt) {
      event.status = retryAt ? 'pending' : 'failed';
      if (retryAt) event.available_at = new Date(retryAt).toISOString();
      return true;
    },
  };
  let handlerCalls = 0;
  const outbox = new PostEventOutbox({
    db,
    handlers: { post_created: async () => { handlerCalls += 1; throw new Error('always fails'); } },
  });

  for (let i = 0; i < 20; i += 1) {
    event.available_at = new Date(0).toISOString();
    await outbox.runOnce();
  }

  assert.equal(event.status, 'failed');
  assert.equal(handlerCalls, 5);
});

test('成功するイベントは完了し、上限の影響を受けない', async () => {
  const event = {
    id: '2', event_type: 'post_created', post_id: 2, attempts: 0, status: 'pending', available_at: new Date(0).toISOString(),
  };
  const db = {
    async claimPostEvents() {
      if (event.status !== 'pending') return [];
      event.attempts += 1;
      return [{ ...event }];
    },
    async completePostEvent() { event.status = 'completed'; return true; },
    async failPostEvent(id, error, retryAt) {
      event.status = retryAt ? 'pending' : 'failed';
      return true;
    },
  };
  const outbox = new PostEventOutbox({ db, handlers: { post_created: async () => {} } });
  await outbox.runOnce();
  assert.equal(event.status, 'completed');
});
