'use strict';

// フォロー集合の取得がページごとの OFFSET ループではなく、上限付きの1問い合わせであること。
const assert = require('node:assert/strict');
const { test } = require('node:test');
const PostgresAdapter = require('./postgres/PostgresAdapter');

function recordingAdapter(rows = []) {
  const adapter = Object.create(PostgresAdapter.prototype);
  const calls = [];
  adapter.pool = {
    async query(sql, params) {
      calls.push({ sql: String(sql), params });
      return { rows };
    },
  };
  return { adapter, calls };
}

test('_getAllFollowIdRows は安全上限付きの1クエリで取得する', async () => {
  const rows = [{ following_id: 1 }, { following_id: 2 }];
  const { adapter, calls } = recordingAdapter(rows);
  assert.deepEqual(await adapter._getAllFollowIdRows(7), rows);
  assert.equal(calls.length, 1);
  assert.match(calls[0].sql, /LIMIT \$2 OFFSET \$3/);
  assert.deepEqual(calls[0].params, [7, 50000, 0]);

  const continuation = recordingAdapter(rows);
  await continuation.adapter._getAllFollowIdRows(7, 500);
  assert.equal(continuation.calls.length, 1);
  assert.deepEqual(continuation.calls[0].params, [7, 49500, 500]);

  const exhausted = recordingAdapter([]);
  assert.deepEqual(await exhausted.adapter._getAllFollowIdRows(7, 50000), []);
  assert.equal(exhausted.calls.length, 0);
});

test('おすすめの親和性は本人分だけ待ち、ゲストや他ユーザーは書き込みから独立する', async () => {
  const { adapter } = recordingAdapter();
  adapter.getUserById = async () => ({block:[]});
  adapter.getMuteIds = async () => [];
  adapter.getPostFeedbackForUser = async () => ({});
  adapter._pendingGenreAffinityDeltas = new Map([['9:g', {userId:9}]]);
  let count = 0;
  adapter.flushPendingAffinityWrites = async () => { count++; };
  const params = {limit:5};
  await adapter.getRecommendedPostIds(params);
  await adapter.getRecommendedPostIds({...params,viewerId:7});
  assert.equal(count,0);
  await adapter.getRecommendedPostIds({...params,viewerId:9});
  assert.equal(count,1);
  adapter._pendingGenreAffinityDeltas.clear();
  adapter._affinityFlushUsers = {keyword:new Set([9])};
  await adapter.getRecommendedPostIds({...params,viewerId:9});
  assert.equal(count,2);
});
