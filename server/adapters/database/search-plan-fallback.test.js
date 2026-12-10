'use strict';

// 詳細検索の再実行フォールバックの回帰テスト。
// 順序走査が全件走査に化けるプランでも、制限時間で打ち切って
// 順序走査を使わないプランで同じ結果を返すことを確認する。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const PostgresAdapter = require('./postgres/PostgresAdapter');
const { parsePostSearchQuery } = require('../../utils/postSearchQuery');

function adapterWithSlowPlan({ failMode = 'timeout' } = {}) {
  const adapter = new PostgresAdapter({});
  const state = { timeoutSet: false, indexScanDisabled: false, selectCount: 0 };
  const client = {
    async query(sql) {
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [] };
      if (sql.includes('statement_timeout')) { state.timeoutSet = true; return { rows: [] }; }
      if (sql.includes('enable_indexscan')) { state.indexScanDisabled = true; return { rows: [] }; }
      if (sql.startsWith('SELECT')) {
        state.selectCount += 1;
        if (!state.indexScanDisabled) {
          if (failMode === 'timeout') {
            const error = new Error('canceling statement due to statement timeout');
            error.code = '57014';
            throw error;
          }
          const error = new Error('some other failure');
          error.code = 'XX000';
          throw error;
        }
        return { rows: [{ id: 5, created_at: '2026-01-01T00:00:00.000Z' }] };
      }
      return { rows: [] };
    },
    release() {},
  };
  adapter.pool = {
    async connect() { return client; },
    async query() { throw new Error('pool.query must not be used for advanced search'); },
  };
  return { adapter, state };
}

const filters = parsePostSearchQuery('テスト投稿 is:reply');

test('制限時間を超えた詳細検索は別プランで再実行され同じ形の結果を返す', async () => {
  const { adapter, state } = adapterWithSlowPlan();
  const result = await adapter.searchPostIds('テスト投稿 is:reply', 30, 0, null, null, { searchFilters: filters });
  assert.deepEqual(result.ids, [5]);
  assert.equal(state.timeoutSet, true);
  assert.equal(state.indexScanDisabled, true);
  assert.equal(state.selectCount, 2);
});

test('制限時間内に終わる詳細検索は再実行されない', async () => {
  const { adapter, state } = adapterWithSlowPlan();
  state.indexScanDisabled = false;
  // 最初の試行から成功するクライアントに差し替える
  adapter.pool.connect = async () => ({
    async query(sql) {
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [] };
      if (sql.includes('statement_timeout')) { state.timeoutSet = true; return { rows: [] }; }
      if (sql.includes('enable_indexscan')) { state.indexScanDisabled = true; return { rows: [] }; }
      if (sql.startsWith('SELECT')) { state.selectCount += 1; return { rows: [{ id: 9, created_at: '2026-01-02T00:00:00.000Z' }] }; }
      return { rows: [] };
    },
    release() {},
  });
  const result = await adapter.searchPostIds('テスト投稿 is:reply', 30, 0, null, null, { searchFilters: filters });
  assert.deepEqual(result.ids, [9]);
  assert.equal(state.timeoutSet, true);
  assert.equal(state.indexScanDisabled, false);
  assert.equal(state.selectCount, 1);
});

test('タイムアウト以外のエラーは再実行されずそのまま伝播する', async () => {
  const { adapter, state } = adapterWithSlowPlan({ failMode: 'other' });
  await assert.rejects(
    () => adapter.searchPostIds('テスト投稿 is:reply', 30, 0, null, null, { searchFilters: filters }),
    (error) => error.code === 'XX000',
  );
  assert.equal(state.indexScanDisabled, false);
  assert.equal(state.selectCount, 1);
});

test('グループ内詳細検索も同じフォールバックを使う', async () => {
  const { adapter, state } = adapterWithSlowPlan();
  const result = await adapter.searchGroupPostIds(1000, 'テスト投稿 is:reply', { limit: 30, searchFilters: filters });
  assert.deepEqual(result.ids, [5]);
  assert.equal(state.indexScanDisabled, true);
});
