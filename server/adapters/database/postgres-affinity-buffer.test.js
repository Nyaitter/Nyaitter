'use strict';

// いいね・スターの親和度更新をバッファへ溜めてまとめる処理の回帰テスト。
// 同じ行への連続した増減を合算し、1回のフラッシュでまとめて反映すること、
// 失敗した分を取りこぼさず次回へ持ち越すことを固定する。

const test = require('node:test');
const assert = require('node:assert/strict');
const PostgresAdapter = require('./postgres/PostgresAdapter');

function recordingAdapter(handler) {
  const queries = [];
  const client = {
    async query(sql, params) {
      queries.push({ sql: String(sql), params });
      return handler(String(sql), params, queries) || { rows: [], rowCount: 0 };
    },
    release() {},
  };
  const adapter = new PostgresAdapter({});
  adapter.pool = {
    connect: async () => client,
    query: async (sql, params) => {
      queries.push({ sql: String(sql), params });
      return handler(String(sql), params, queries) || { rows: [], rowCount: 0 };
    },
  };
  return { adapter, queries };
}

test('いいねと取り消しを合算し、差がゼロのキーワードは書き込まない', async () => {
  const { adapter, queries } = recordingAdapter(() => null);
  adapter.queueUserKeywordAffinityDelta(7, ['Cat'], 1);
  adapter.queueUserKeywordAffinityDelta(7, ['cat'], -1);
  await adapter.flushPendingAffinityWrites();
  assert.equal(queries.length, 0, '相殺されて差分が残らなければ DB へ触らない');
});

test('複数回の増減を1回のトランザクションでまとめて反映する', async () => {
  const { adapter, queries } = recordingAdapter(() => ({ rows: [], rowCount: 1 }));
  adapter.queueUserKeywordAffinityDelta(7, ['cat', 'nyan'], 1);
  adapter.queueUserKeywordAffinityDelta(9, ['cat'], 3);
  adapter.queueUserKeywordAffinityDelta(7, ['cat'], 1);
  adapter.queueUserKeywordAffinityDelta(7, ['nyan'], -1);
  await adapter.flushPendingAffinityWrites();
  assert.equal(queries.filter((q) => q.sql === 'BEGIN').length, 1);
  assert.equal(queries.filter((q) => q.sql === 'COMMIT').length, 1);
  const upsert = queries.find((q) => q.sql.includes('unnest($1::int[], $2::text[], $3::numeric[])'));
  assert.ok(upsert);
  assert.deepEqual(upsert.params[0], [7, 9]);
  assert.deepEqual(upsert.params[1], ['cat', 'cat']);
  assert.deepEqual(upsert.params[2], [2, 3]);
  const cleanup = queries.filter((q) => q.sql.includes('DELETE FROM user_keyword_affinities'));
  assert.equal(cleanup.length, 1);
  assert.match(cleanup[0].sql, /d\.delta < 0/);
  const flushQuery = queries.find((q) => q.sql.includes('UPDATE user_keyword_affinities a'));
  assert.ok(flushQuery);
  assert.match(flushQuery.sql, /IS DISTINCT FROM a\.score/);
  // 反映済みのバッファは空になり、次のフラッシュは何もしない。
  queries.length = 0;
  await adapter.flushPendingAffinityWrites();
  assert.equal(queries.length, 0);
});

test('バッファ書き込みに失敗した差分は失わず次のフラッシュで再送する', async () => {
  let shouldFail = true;
  const { adapter, queries } = recordingAdapter((sql) => {
    if (shouldFail && sql.includes('unnest(')) throw new Error('db unavailable');
    return { rows: [], rowCount: 1 };
  });
  adapter.queueUserKeywordAffinityDelta(7, ['cat'], 1);
  await adapter.flushPendingAffinityWrites();
  assert.equal(adapter._pendingKeywordAffinityDeltas.size, 1);
  assert.equal(adapter._pendingKeywordAffinityDeltas.get('7\u0000cat').delta, 1);

  adapter.queueUserKeywordAffinityDelta(7, ['cat'], 1);
  shouldFail = false;
  queries.length = 0;
  await adapter.flushPendingAffinityWrites();
  const upsert = queries.find((q) => q.sql.includes('unnest('));
  assert.ok(upsert);
  assert.deepEqual(upsert.params[2], [2], '失敗分と新しい分を合算して再送する');
  assert.equal(adapter._pendingKeywordAffinityDeltas.size, 0);
});
