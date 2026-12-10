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

function adapterWithSimplePlan({
  failMode = 'timeout',
  plan = 'Index Only Scan using idx_posts_search_ordered on posts',
  orderedDelayMs = 0,
  plainDelayMs = 0,
  substringDelayMs = 0,
  substringFailMode = 'ok',
} = {}) {
  const adapter = new PostgresAdapter({});
  adapter._getTagRelations = async () => null;
  const state = {
    settings: [], orderedSelects: 0, plainSelects: 0, substringSelects: 0, explains: 0,
    orderedSql: [], plainSql: [], substringSql: [], substringValues: [], cancels: [], releases: 0,
  };
  const pendingByPid = new Map();
  let nextPid = 1000;
  const makeClient = () => {
    const client = {
      processID: nextPid++,
      async query(sql, values) {
        if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [] };
        if (sql.startsWith('BEGIN;') || sql.startsWith('SET LOCAL')) {
          state.settings.push(sql);
          return { rows: [] };
        }
        if (sql.startsWith('SELECT')) {
          const substring = sql.includes('position(lower(') && sql.includes('ILIKE');
          const ordered = sql.includes('position(lower(') && !substring;
          if (substring) {
            state.substringSelects += 1;
            state.substringSql.push(sql);
            state.substringValues.push(values);
          } else if (ordered) {
            state.orderedSelects += 1;
            state.orderedSql.push(sql);
          } else {
            state.plainSelects += 1;
            state.plainSql.push(sql);
          }
          const delayMs = substring ? substringDelayMs : ordered ? orderedDelayMs : plainDelayMs;
          await new Promise((resolve, reject) => {
            const timer = setTimeout(resolve, delayMs);
            pendingByPid.set(client.processID, () => {
              clearTimeout(timer);
              const error = new Error('canceling statement due to user request');
              error.code = '57014';
              reject(error);
            });
          });
          pendingByPid.delete(client.processID);
          if (ordered && failMode !== 'ok') {
            const error = new Error(failMode === 'timeout' ? 'canceling statement due to statement timeout' : 'some other failure');
            error.code = failMode === 'timeout' ? '57014' : 'XX000';
            throw error;
          }
          if (substring && substringFailMode !== 'ok') {
            const error = new Error('canceling statement due to statement timeout');
            error.code = '57014';
            throw error;
          }
          return { rows: [{ id: 7, created_at: '2026-01-01T00:00:00.000Z' }] };
        }
        return { rows: [] };
      },
      release() { state.releases += 1; },
    };
    return client;
  };
  adapter.pool = {
    async connect() { return makeClient(); },
    async query(sql, values) {
      if (sql.startsWith('EXPLAIN')) {
        state.explains += 1;
        return { rows: [{ 'QUERY PLAN': plan }] };
      }
      if (sql.includes('pg_cancel_backend')) {
        state.cancels.push(values[0]);
        pendingByPid.get(values[0])?.();
        return { rows: [{ pg_cancel_backend: true }] };
      }
      if (sql.startsWith('SELECT')) {
        state.plainSelects += 1;
        state.plainSql.push(sql);
        return { rows: [{ id: 7, created_at: '2026-01-01T00:00:00.000Z' }] };
      }
      return { rows: [] };
    },
  };
  return { adapter, state };
}

test('単純検索は順序走査が制限時間を超えたら通常プランで同じ結果を返す', async () => {
  const { adapter, state } = adapterWithSimplePlan();
  const result = await adapter.searchPostIds('ねこ', 30, 0);
  assert.deepEqual(result.ids, [7]);
  assert.equal(state.explains, 1);
  assert.equal(state.orderedSelects, 1);
  assert.equal(state.plainSelects, 1);
  assert.ok(state.settings.some((sql) => sql.includes('enable_bitmapscan')));
  assert.ok(state.settings.some((sql) => sql.includes('enable_seqscan')));
  assert.ok(state.settings.some((sql) => sql.includes('statement_timeout')));
  // 試行結果を再利用し、同じ条件では試行を繰り返さない。
  adapter._simpleSearchCache.clear();
  const again = await adapter.searchPostIds('ねこ', 30, 0);
  assert.deepEqual(again.ids, [7]);
  assert.equal(state.explains, 1);
  assert.equal(state.orderedSelects, 1);
  assert.equal(state.plainSelects, 2);
});

test('単純検索は順序走査が制限時間内に終われば再実行されず、次回も順序走査を使う', async () => {
  const { adapter, state } = adapterWithSimplePlan({ failMode: 'ok' });
  const result = await adapter.searchPostIds('ねこ', 30, 0);
  assert.deepEqual(result.ids, [7]);
  assert.equal(state.orderedSelects, 1);
  assert.equal(state.plainSelects, 0);
  adapter._simpleSearchCache.clear();
  const again = await adapter.searchPostIds('ねこ', 30, 0);
  assert.deepEqual(again.ids, [7]);
  assert.equal(state.explains, 1);
  assert.equal(state.orderedSelects, 2);
  assert.equal(state.plainSelects, 0);
});

test('単純検索の順序走査は部分文字列の位置判定で照合し、通常プランはパターン照合のまま', async () => {
  const { adapter, state } = adapterWithSimplePlan({ failMode: 'ok' });
  const result = await adapter.searchPostIds('ねこ', 30, 0);
  assert.deepEqual(result.ids, [7]);
  assert.equal(state.orderedSelects, 1);
  assert.equal(state.plainSelects, 0);
  assert.ok(state.orderedSql[0].includes('position(lower($1) in view_content_lower) > 0'));
  assert.ok(!state.orderedSql[0].includes('ILIKE'));
});

test('単純検索のタイムアウト以外のエラーはそのまま伝播する', async () => {
  const { adapter, state } = adapterWithSimplePlan({ failMode: 'other' });
  await assert.rejects(
    () => adapter.searchPostIds('ねこ', 30, 0),
    (error) => error.code === 'XX000',
  );
  assert.equal(state.plainSelects, 0);
});

test('候補確認型プランでは通常プランが先に終われば順序走査を打ち切る', async () => {
  const { adapter, state } = adapterWithSimplePlan({
    failMode: 'ok',
    plan: 'Bitmap Heap Scan on posts',
    orderedDelayMs: 50,
    plainDelayMs: 0,
  });
  const result = await adapter.searchPostIds('ねこ', 30, 0);
  assert.deepEqual(result.ids, [7]);
  assert.equal(state.plainSelects, 1);
  assert.equal(state.orderedSelects, 1);
  assert.equal(state.cancels.length, 1);
  // 勝った方式を再利用し、次回は通常プランだけを実行する。
  adapter._simpleSearchCache.clear();
  const again = await adapter.searchPostIds('ねこ', 30, 0);
  assert.deepEqual(again.ids, [7]);
  assert.equal(state.explains, 1);
  assert.equal(state.orderedSelects, 1);
  assert.equal(state.plainSelects, 2);
});

test('候補確認型プランでは順序走査がすぐ終われば通常プランを始めない', async () => {
  const { adapter, state } = adapterWithSimplePlan({
    failMode: 'ok',
    plan: 'Bitmap Heap Scan on posts',
    orderedDelayMs: 0,
    plainDelayMs: 50,
  });
  const result = await adapter.searchPostIds('ねこ', 30, 0);
  assert.deepEqual(result.ids, [7]);
  assert.equal(state.plainSelects, 0);
  assert.equal(state.orderedSelects, 1);
  assert.equal(state.cancels.length, 0);
  adapter._simpleSearchCache.clear();
  const again = await adapter.searchPostIds('ねこ', 30, 0);
  assert.deepEqual(again.ids, [7]);
  assert.equal(state.explains, 1);
  assert.equal(state.orderedSelects, 2);
  assert.equal(state.plainSelects, 0);
});

test('候補確認型プランで順序走査が制限時間を超えたら通常プランの結果を返す', async () => {
  const { adapter, state } = adapterWithSimplePlan({
    failMode: 'timeout',
    plan: 'Bitmap Heap Scan on posts',
    orderedDelayMs: 0,
    plainDelayMs: 20,
  });
  const result = await adapter.searchPostIds('ねこ', 30, 0);
  assert.deepEqual(result.ids, [7]);
  assert.equal(state.cancels.length, 0);
});

test('タグ共起は期限切れでも古い結果を返しながら背景で更新する', async () => {
  const { TagRelationsCache } = require('../../utils/relatedWords');
  const cache = new TagRelationsCache();
  const first = await cache.get(async () => [['ねこ', 'いぬ']]);
  assert.ok(first.frequency.has('ねこ'));
  cache.cached.at = Date.now() - 120000;
  let releaseLoad;
  const stale = await cache.get(() => new Promise((resolve) => {
    releaseLoad = () => resolve([['とり', 'さかな']]);
  }));
  assert.ok(stale.frequency.has('ねこ'));
  releaseLoad();
  await new Promise((resolve) => setTimeout(resolve, 10));
  const refreshed = await cache.get(async () => [['うま']]);
  assert.ok(refreshed.frequency.has('とり'));
});

test('候補確認型プランでは遅れて終わる通常プランを打ち切る', async () => {
  const { adapter, state } = adapterWithSimplePlan({
    failMode: 'ok',
    plan: 'Bitmap Heap Scan on posts',
    orderedDelayMs: 20,
    plainDelayMs: 80,
  });
  const result = await adapter.searchPostIds('ねこ', 30, 0);
  assert.deepEqual(result.ids, [7]);
  assert.equal(state.plainSelects, 1);
  assert.equal(state.orderedSelects, 1);
  assert.equal(state.cancels.length, 1);
});

test('候補確認型プランでは部分文字列プランが先に終われば採用し次回も使う', async () => {
  const { adapter, state } = adapterWithSimplePlan({
    failMode: 'ok',
    plan: 'Bitmap Heap Scan on posts',
    orderedDelayMs: 80,
    plainDelayMs: 80,
    substringDelayMs: 0,
  });
  const result = await adapter.searchPostIds('tag999', 30, 0);
  assert.deepEqual(result.ids, [7]);
  assert.equal(state.substringSelects, 1);
  // 候補条件は先頭1文字を落とした部分文字列、厳密条件は検索語そのもの。
  assert.deepEqual(state.substringValues[0].slice(0, 2), ['%ag999%', 'tag999']);
  assert.ok(state.substringSql[0].includes('view_content ILIKE $1'));
  assert.ok(state.substringSql[0].includes('position(lower($2) in view_content_lower) > 0'));
  assert.ok(state.settings.some((sql) => sql.includes('enable_indexscan = off')));
  // 勝った方式を再利用し、次回は部分文字列プランだけを実行する。
  adapter._simpleSearchCache.clear();
  const again = await adapter.searchPostIds('tag999', 30, 0);
  assert.deepEqual(again.ids, [7]);
  assert.equal(state.explains, 1);
  assert.equal(state.substringSelects, 2);
  assert.equal(state.plainSelects, 0);
  assert.equal(state.orderedSelects, 1);
});

test('部分文字列プランが制限時間を超えたら通常プランの結果を返す', async () => {
  const { adapter, state } = adapterWithSimplePlan({
    failMode: 'timeout',
    plan: 'Bitmap Heap Scan on posts',
    orderedDelayMs: 0,
    plainDelayMs: 20,
    substringDelayMs: 0,
    substringFailMode: 'timeout',
  });
  const result = await adapter.searchPostIds('tag999', 30, 0);
  assert.deepEqual(result.ids, [7]);
  assert.equal(state.substringSelects, 1);
  assert.equal(state.plainSelects, 1);
});

test('短い語と ASCII でない語では部分文字列プランを使わない', async () => {
  for (const word of ['tag9', 'テスト投稿です']) {
    const { adapter, state } = adapterWithSimplePlan({
      failMode: 'ok',
      plan: 'Bitmap Heap Scan on posts',
      orderedDelayMs: 80,
      plainDelayMs: 0,
      substringDelayMs: 0,
    });
    const result = await adapter.searchPostIds(word, 30, 0);
    assert.deepEqual(result.ids, [7]);
    assert.equal(state.substringSelects, 0, word);
  }
});
