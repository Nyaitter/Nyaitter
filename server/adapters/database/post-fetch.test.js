'use strict';

// ポスト取得経路のクエリ形の回帰テスト。
// フォロー中タイムラインは著者が多い場合に走査を試し、制限時間を
// 超えたら著者ごとの取得へ切り替える。通知は取得範囲を先に絞る。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const PostgresAdapter = require('./postgres/PostgresAdapter');

function timelineAdapter({ authorCount, scanFails = false }) {
  const adapter = new PostgresAdapter({});
  const state = { scanSelects: 0, lateralSelects: 0, timeouts: [] };
  const postRow = {
    id: 11, user_id: 2, content: '本文', view_content: '本文', attachments: [],
    tags: [], genres: [], created_at: '2026-01-01T00:00:00.000Z',
    author_id: 2, author_name: '著者', author_handle: 'author',
  };
  const client = {
    async query(sql) {
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [] };
      if (sql.includes('statement_timeout')) { state.timeouts.push(sql); return { rows: [] }; }
      if (sql.includes('user_id = ANY')) {
        state.scanSelects += 1;
        if (scanFails) {
          const error = new Error('canceling statement due to statement timeout');
          error.code = '57014';
          throw error;
        }
        return { rows: [postRow] };
      }
      return { rows: [] };
    },
    release() {},
  };
  adapter.pool = {
    async connect() { return client; },
    async query(sql) {
      if (sql.includes('FROM follows')) {
        return { rows: Array.from({ length: authorCount }, (_, i) => ({ author_id: i + 2 })) };
      }
      if (sql.includes('JOIN LATERAL')) {
        state.lateralSelects += 1;
        return { rows: [postRow] };
      }
      return { rows: [] };
    },
  };
  adapter._applyPostBodyArchive = async () => {};
  return { adapter, state };
}

test('フォロー中タイムラインは著者が多い場合に走査で取得する', async () => {
  const { adapter, state } = timelineAdapter({ authorCount: 300 });
  const result = await adapter.getTimelinePostIds({ tab: 'following', viewerId: 1000, limit: 30 });
  assert.deepEqual(result.ids, [11]);
  assert.equal(state.scanSelects, 1);
  assert.equal(state.lateralSelects, 0);
  assert.equal(state.timeouts.length, 1);
});

test('フォロー中タイムラインの走査が制限時間を超えたら著者ごとの取得へ切り替える', async () => {
  const { adapter, state } = timelineAdapter({ authorCount: 300, scanFails: true });
  const result = await adapter.getTimelinePostIds({ tab: 'following', viewerId: 1000, limit: 30 });
  assert.deepEqual(result.ids, [11]);
  assert.equal(state.scanSelects, 1);
  assert.equal(state.lateralSelects, 1);
});

test('フォロー中タイムラインは著者が少ない場合に著者ごとに取得する', async () => {
  const { adapter, state } = timelineAdapter({ authorCount: 10 });
  const result = await adapter.getTimelinePostIds({ tab: 'following', viewerId: 1000, limit: 30 });
  assert.deepEqual(result.ids, [11]);
  assert.equal(state.scanSelects, 0);
  assert.equal(state.lateralSelects, 1);
});

test('通知は取得範囲を絞ってから著者と対象ポストを結合する', async () => {
  const adapter = new PostgresAdapter({});
  let captured = '';
  adapter.pool = {
    async query(sql) {
      captured = sql;
      return { rows: [] };
    },
  };
  await adapter.getNotifications(1000, 50, 3000);
  const limitAt = captured.indexOf('LIMIT');
  const joinAt = captured.indexOf('LEFT JOIN users');
  assert.ok(limitAt > 0 && joinAt > limitAt);
});

test('ID指定のポスト取得は著者を結合せず分けて引く', async () => {
  const adapter = new PostgresAdapter({});
  const queries = [];
  adapter.pool = {
    async query(sql, values) {
      queries.push(sql);
      if (sql.includes('FROM posts')) {
        return {
          rows: [
            { id: 11, user_id: 2, content: '本文', view_content: '本文', attachments: [], tags: [], genres: [], created_at: '2026-01-01T00:00:00.000Z' },
            { id: 12, user_id: 3, content: '本文2', view_content: '本文2', attachments: [], tags: [], genres: [], created_at: '2026-01-01T00:00:00.000Z' },
          ],
        };
      }
      if (sql.includes('FROM users')) {
        assert.deepEqual(values[0], [2, 3]);
        return {
          rows: [
            { id: 2, name: '著者', handle: 'author', settings: {}, block: [] },
          ],
        };
      }
      return { rows: [] };
    },
  };
  adapter._applyPostBodyArchive = async () => {};
  const posts = await adapter.getPostsByIds([11, 12]);
  assert.equal(posts.length, 2);
  assert.equal(posts[0].author.name, '著者');
  assert.ok(!posts[1].author);
  assert.ok(queries.every((sql) => !sql.includes('LEFT JOIN users')));
});
