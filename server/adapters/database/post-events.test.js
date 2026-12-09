'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const PostgresAdapter = require('./postgres/PostgresAdapter');

// post_events の ID は 2^53 を超えることがある。Number を経由すると別 ID に
// 化けて完了・失敗の更新が届かなくなるため、文字列のまま渡ることを固定する。
test('post_events の完了・失敗は大きな ID でも文字列のまま渡る', async () => {
  const db = new PostgresAdapter({});
  const calls = [];
  db.pool = {
    query: async (sql, params) => {
      calls.push(params);
      return { rowCount: 1 };
    },
  };
  const bigId = '1215326274675966040';
  assert.equal(await db.completePostEvent(bigId), true);
  assert.equal(calls[0][0], bigId);
  assert.equal(await db.failPostEvent(bigId, new Error('x'), null), true);
  assert.equal(calls[1][0], bigId);
  assert.equal(await db.completePostEvent('not-a-number'), false);
  assert.equal(calls.length, 2);
});
