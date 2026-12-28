'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const PostgresAdapter = require('./postgres/PostgresAdapter');
const { POST_EVENTS_CHANNEL } = require('./postgres/sections/postEvents');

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

function recordingPool(handler) {
  const queries = [];
  const client = {
    async query(sql, params) {
      queries.push({ sql: String(sql), params });
      return handler(String(sql), params) || { rows: [], rowCount: 0 };
    },
    release() {},
  };
  return {
    queries,
    pool: {
      connect: async () => client,
      query: async (sql, params) => {
        queries.push({ sql: String(sql), params });
        return handler(String(sql), params) || { rows: [], rowCount: 0 };
      },
    },
  };
}

test('イベント投入は INSERT と同じトランザクションで通知を送る', async () => {
  const { pool, queries } = recordingPool((sql) => {
    if (sql.startsWith('INSERT INTO post_events')) return { rows: [{ id: '10' }], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  });
  const db = new PostgresAdapter({});
  db.pool = pool;
  const row = await db.enqueuePostEvent('post.created', { postId: 5 }, { postId: 5 });
  assert.equal(row.id, '10');
  assert.equal(queries.length, 2);
  assert.match(queries[1].sql, /pg_notify/);
  assert.deepEqual(queries[1].params, [POST_EVENTS_CHANNEL]);
});

test('イベント取得は待機分とロック切れ分を部分索引向きに分けて SKIP LOCKED で取る', async () => {
  const { pool, queries } = recordingPool((sql) => {
    if (sql.includes('UPDATE post_events e')) return { rows: [{ id: '1' }], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  });
  const db = new PostgresAdapter({});
  db.pool = pool;
  const rows = await db.claimPostEvents(25, 'worker-a');
  assert.equal(rows.length, 1);
  const claim = queries.find((q) => q.sql.includes('UPDATE post_events e'));
  assert.ok(claim);
  assert.equal((claim.sql.match(/FOR UPDATE SKIP LOCKED/g) || []).length, 2);
  assert.match(claim.sql, /status = 'pending' AND available_at <= NOW\(\)/);
  assert.match(claim.sql, /status = 'processing' AND locked_at < NOW\(\) - INTERVAL '60 seconds'/);
  assert.match(claim.sql, /ORDER BY priority ASC, id ASC/);
  assert.deepEqual(claim.params, [25, 'worker-a']);
});

test('post.created の処理は完了更新と親和度加算を同じトランザクションで一度だけ行う', async () => {
  const { pool, queries } = recordingPool((sql) => {
    if (sql.includes("SET status = 'completed'")) return { rows: [], rowCount: 1 };
    if (sql.includes('INSERT INTO user_keyword_affinities')) return { rows: [], rowCount: 2 };
    return { rows: [], rowCount: 0 };
  });
  const db = new PostgresAdapter({});
  db.pool = pool;
  db.getPostById = async () => ({ id: 5, userId: 7, tags: ['cat', 'nyan'], genres: [] });
  const result = await db.processPostCreatedEvent({ id: '99', post_id: 5 });
  assert.deepEqual(result, { postEventCompleted: true });
  const completedIndex = queries.findIndex((q) => q.sql.includes("SET status = 'completed'"));
  const affinityIndex = queries.findIndex((q) => q.sql.includes('INSERT INTO user_keyword_affinities'));
  assert.ok(completedIndex >= 0 && affinityIndex > completedIndex);
  assert.equal(queries[0].sql, 'BEGIN');
  assert.ok(queries.some((q) => q.sql === 'COMMIT'));
  const affinity = queries[affinityIndex];
  assert.deepEqual(affinity.params.slice(0, 2), [7, ['cat', 'nyan']]);
});

test('完了済み・取得されていないイベントは親和度を加算し直さない', async () => {
  const { pool, queries } = recordingPool((sql) => {
    if (sql.includes("SET status = 'completed'")) return { rows: [], rowCount: 0 };
    return { rows: [], rowCount: 0 };
  });
  const db = new PostgresAdapter({});
  db.pool = pool;
  let touched = 0;
  db.getPostById = async () => { touched += 1; return { id: 5, userId: 7, tags: ['cat'], genres: [] }; };
  const result = await db.processPostCreatedEvent({ id: '99', post_id: 5 });
  assert.deepEqual(result, { postEventCompleted: true });
  assert.equal(touched, 0);
  assert.ok(!queries.some((q) => q.sql.includes('user_keyword_affinities')));
  assert.ok(queries.some((q) => q.sql === 'COMMIT'));
});
