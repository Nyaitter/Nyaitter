'use strict';

// 直近90日のいいね総数カウンタの維持経路の回帰テスト。
// 実 DB の代わりにクエリを記録するクライアントで、増減・差し引き・
// 期限切れ掃除が想定した形で発行されることを固定する。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const PostgresAdapter = require('./postgres/PostgresAdapter');
const { startRetentionSweeper } = require('../../services/RetentionSweeper');

function recordingAdapter(handler) {
  const adapter = new PostgresAdapter({});
  const calls = [];
  const client = {
    async query(sql, params) {
      calls.push({ sql: String(sql), params });
      return handler(String(sql), params) || { rows: [], rowCount: 0 };
    },
    release() {},
  };
  adapter.pool = {
    async connect() { return client; },
    async query(sql, params) {
      calls.push({ sql: String(sql), params });
      return handler(String(sql), params) || { rows: [], rowCount: 0 };
    },
  };
  adapter._likeTotalsTableState = { ready: true, checkedAt: Date.now() };
  return { adapter, calls };
}

test('いいね付与と解除で総数カウンタが同じトランザクションで増減する', async () => {
  let liked = false;
  const { adapter, calls } = recordingAdapter((sql) => {
    if (sql.startsWith('DELETE FROM likes')) {
      return liked
        ? { rows: [{ created_at: '2026-12-01T00:00:00.000Z' }], rowCount: 1 }
        : { rows: [], rowCount: 0 };
    }
    if (sql.startsWith('INSERT INTO likes')) { liked = true; return { rows: [{ '?column?': 1 }], rowCount: 1 }; }
    if (sql.includes('UPDATE posts')) return { rows: [{ like_count: 1, tags: [], genres: [] }], rowCount: 1 };
    return null;
  });

  const added = await adapter.toggleLike(7, 42);
  assert.equal(added.liked, true);
  const adjustAdd = calls.find((c) => c.sql.includes('user_like_daily_counts'));
  assert.ok(adjustAdd, '付与時に日次内訳と総数を増やす');
  assert.deepEqual(adjustAdd.params.slice(0, 2), [7, 1]);

  calls.length = 0;
  const removed = await adapter.toggleLike(7, 42);
  assert.equal(removed.liked, false);
  const adjustRemove = calls.find((c) => c.sql.includes('user_like_daily_counts'));
  assert.ok(adjustRemove, '解除時に日次内訳と総数を減らす');
  assert.deepEqual(adjustRemove.params.slice(0, 2), [7, -1]);
  assert.equal(adjustRemove.params[2], '2026-12-01T00:00:00.000Z', '減らす日は元のいいねの日');
});

test('ポスト削除の差し引きは期限切れ差し引き済みの日を除く', async () => {
  const { adapter, calls } = recordingAdapter(() => null);
  await adapter._decrementLikeTotalsForPosts(adapter.pool, [10, 11], 99);
  const call = calls.find((c) => c.sql.includes('user_like_totals'));
  assert.ok(call);
  assert.match(call.sql, /swept_through_day/);
  assert.deepEqual(call.params, [[10, 11], 99]);
});

test('期限切れ掃除は対象日が進んだときだけ差し引いて位置を進める', async () => {
  const { adapter, calls } = recordingAdapter((sql) => {
    if (sql.includes('FROM user_like_totals_state')) {
      return { rows: [{ swept_through_day: '2026-09-01', target_day: '2026-09-11' }], rowCount: 1 };
    }
    if (sql.includes('DELETE FROM user_like_daily_counts')) return { rows: [], rowCount: 3 };
    return null;
  });
  const updated = await adapter.expireLikeTotals();
  assert.equal(updated, 3);
  assert.ok(calls.some((c) => c.sql.includes('DELETE FROM user_like_daily_counts')));
  assert.ok(calls.some((c) => c.sql.startsWith('UPDATE user_like_totals_state')));

  const idle = recordingAdapter((sql) => {
    if (sql.includes('FROM user_like_totals_state')) {
      return { rows: [{ swept_through_day: '2026-09-11', target_day: '2026-09-11' }], rowCount: 1 };
    }
    return null;
  });
  assert.equal(await idle.adapter.expireLikeTotals(), 0);
  assert.ok(!idle.calls.some((c) => c.sql.includes('DELETE FROM user_like_daily_counts')));
});

test('保持期間の定期掃除がいいね総数の期限切れ差し引きも行う', async () => {
  let expired = 0;
  const db = {
    async deleteExpiredRetentionRows() { return {}; },
    async expireLikeTotals() { expired += 1; return 0; },
  };
  const sweeper = startRetentionSweeper(db, { autoStart: false, logger: { log: () => {}, error: () => {} } });
  await sweeper.run();
  sweeper.stop();
  assert.equal(expired, 1);
});

test('おすすめのいいね評価価値は総数カウンタだけから集計し、付けた人を数え直さない', async () => {
  const candidate = {
    id: 1, user_id: 2, created_at: new Date().toISOString(), tags: [], genres: [],
    like_count: 3, star_count: 0, repost_count: 0, reply_count: 0, recommendation_penalty: 0,
  };
  const { adapter, calls } = recordingAdapter((sql) => {
    if (sql.includes('information_schema.tables')) return { rows: [{ n: 2 }], rowCount: 1 };
    if (sql.includes('FROM user_like_totals_state')) return { rows: [{ '?column?': 1 }], rowCount: 1 };
    if (sql.includes('FROM likes l')) return { rows: [{ post_id: 1, weight: 1.5 }], rowCount: 1 };
    if (sql.includes("INTERVAL '7 days'")) return { rows: [], rowCount: 0 };
    if (sql.includes('FROM posts p')) return { rows: [candidate], rowCount: 1 };
    return null;
  });
  delete adapter._likeTotalsTableState;
  const result = await adapter.getRecommendedPostIds({ viewerId: null, limit: 30 });
  assert.deepEqual(result.ids, [1]);
  const weightQuery = calls.find((c) => c.sql.includes('FROM likes l'));
  assert.ok(weightQuery, '総数カウンタと結合して集計する');
  assert.match(weightQuery.sql, /LEFT JOIN user_like_totals/);
  assert.ok(!calls.some((c) => c.sql.includes('ARRAY_AGG')), 'カウンタの無い付けた人を集めない');
  assert.ok(!calls.some((c) => c.sql.includes("INTERVAL '90 days'")), '付けた人の総数を数え直さない');
  assert.ok(
    calls.some((c) => c.sql.includes('FROM user_like_totals_state WHERE id = 1')),
    '差し引き位置が無いDBではカウンタを使わない',
  );
});

test('単純検索の同じ条件は30秒保持され、条件が違えば引き直す', async () => {
  const adapter = new PostgresAdapter({});
  let calls = 0;
  adapter._searchSimplePostIdsUncached = async () => {
    calls += 1;
    return { rows: [
      { id: 3, created_at: '2026-12-20T00:00:03.000Z', tier: 0 },
      { id: 2, created_at: '2026-12-20T00:00:02.000Z', tier: 0 },
      { id: 1, created_at: '2026-12-20T00:00:01.000Z', tier: 0 },
    ] };
  };
  const options = { normalizedLimit: 30, normalizedOffset: 0, normalizedBeforeId: null, decodedCursor: null, cursorTier: null };
  const first = await adapter._searchSimplePostIds('ねこ', options);
  assert.deepEqual(first.ids, [3, 2, 1]);
  assert.deepEqual(first.tiers, { 3: 0, 2: 0, 1: 0 });
  first.ids.push(99);
  const second = await adapter._searchSimplePostIds('ねこ', options);
  assert.equal(calls, 1);
  assert.deepEqual(second.ids, [3, 2, 1], '返した配列を書き換えても保持分は変わらない');
  const narrowed = await adapter._searchSimplePostIds('ねこ', { ...options, normalizedLimit: 2 });
  assert.equal(calls, 1, 'limit 違いは同じ保持分から切り直す');
  assert.deepEqual(narrowed.ids, [3, 2]);
  assert.equal(narrowed.has_more, true);
  assert.deepEqual(narrowed.tiers, { 3: 0, 2: 0 });
  await adapter._searchSimplePostIds('いぬ', options);
  assert.equal(calls, 2);
  await adapter._searchSimplePostIds('ねこ', { ...options, normalizedOffset: 30 });
  assert.equal(calls, 3);
});
