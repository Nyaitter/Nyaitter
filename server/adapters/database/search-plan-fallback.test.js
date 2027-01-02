'use strict';

// 検索プランの競走と再実行フォールバックの回帰テスト。
// 順序走査と候補確認のどちらが速いかは条件で変わるため、先に終わった
// 方を採用し、どちらも制限時間を超えたら従来の再実行で同じ結果を返す。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const PostgresAdapter = require('./postgres/PostgresAdapter');
const { parsePostSearchQuery, buildPostSearchSql } = require('../../utils/postSearchQuery');

function adapterWithAdvancedPlan({
  orderedDelayMs = 0,
  candidateDelayMs = 0,
  orderedFail = null,
  orderedFailTimes = Infinity,
  candidateFail = null,
  candidatePlan = 'Bitmap Heap Scan on posts',
  fallbackFailTimes = 1,
} = {}) {
  const adapter = new PostgresAdapter({});
  const state = {
    orderedSelects: 0, candidateSelects: 0, fallbackSelects: 0, candidateExplains: 0,
    orderedSql: [], candidateSql: [], candidateValues: [], cancels: [], settings: [],
  };
  const pendingByPid = new Map();
  const cancelBackend = values => {
    state.cancels.push(values[0]);
    pendingByPid.get(values[0])?.();
    return { rows: [{ pg_cancel_backend: true }] };
  };
  let nextPid = 2000;
  const makeClient = () => {
    const client = {
      processID: nextPid++,
      settings: [],
      async query(sql, values) {
        if (sql.includes('pg_cancel_backend')) return cancelBackend(values);
        if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [] };
        if (sql.startsWith('BEGIN;') || sql.startsWith('SET LOCAL')) {
          client.settings.push(sql);
          state.settings.push(sql);
          return { rows: [] };
        }
        if (sql.startsWith('EXPLAIN')) {
          state.candidateExplains += 1;
          return { rows: [{ 'QUERY PLAN': candidatePlan }] };
        }
        if (sql.startsWith('SELECT')) {
          const settings = client.settings.join(';');
          const mode = settings.includes('enable_bitmapscan')
            ? 'ordered'
            : (settings.includes("statement_timeout = '5000ms'") ? 'candidate' : 'fallback');
          state[`${mode}Selects`] += 1;
          if (mode !== 'fallback') state[`${mode}Sql`].push(sql);
          if (mode === 'candidate') state.candidateValues.push(values);
          const delayMs = mode === 'ordered' ? orderedDelayMs : mode === 'candidate' ? candidateDelayMs : 0;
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
          const fail = mode === 'ordered'
            ? (state.orderedSelects <= orderedFailTimes ? orderedFail : null)
            : mode === 'candidate' ? candidateFail : null;
          if (fail) {
            const error = new Error(fail === 'timeout' ? 'canceling statement due to statement timeout' : 'some other failure');
            error.code = fail === 'timeout' ? '57014' : 'XX000';
            throw error;
          }
          if (mode === 'fallback' && state.fallbackSelects <= fallbackFailTimes) {
            const error = new Error('canceling statement due to statement timeout');
            error.code = '57014';
            throw error;
          }
          return { rows: [{ id: mode === 'fallback' ? 5 : 7, created_at: '2026-01-01T00:00:00.000Z' }] };
        }
        return { rows: [] };
      },
      release() {},
    };
    return client;
  };
  adapter.pool = {
    async connect() { return makeClient(); },
    async query(sql, values) {
      if (sql.includes('pg_cancel_backend')) return cancelBackend(values);
      throw new Error('pool.query must not be used for advanced search');
    },
  };
  return { adapter, state };
}

const filters = parsePostSearchQuery('テスト投稿 is:reply');

test('詳細検索は順序走査が制限時間を超えたら候補確認の結果を返し、次回も候補確認を使う', async () => {
  const { adapter, state } = adapterWithAdvancedPlan({ orderedFail: 'timeout', candidateDelayMs: 20 });
  const result = await adapter.searchPostIds('テスト投稿 is:reply', 30, 0, null, null, { searchFilters: filters });
  assert.deepEqual(result.ids, [7]);
  assert.equal(state.orderedSelects, 1);
  assert.equal(state.candidateSelects, 1);
  assert.ok(state.orderedSql[0].includes('position($1 in view_content_lower)'));
  assert.ok(state.orderedSql[0].includes('position($1 in tags_search_text_lower)'));
  assert.ok(state.candidateSql[0].includes('ILIKE'));
  const again = await adapter.searchPostIds('テスト投稿 is:reply', 30, 0, null, null, { searchFilters: filters });
  assert.deepEqual(again.ids, [7]);
  assert.equal(state.orderedSelects, 1);
  assert.equal(state.candidateSelects, 2);
});

test('詳細検索は順序走査がすぐ終われば候補確認を始めない', async () => {
  const { adapter, state } = adapterWithAdvancedPlan({ candidateDelayMs: 50 });
  const result = await adapter.searchPostIds('テスト投稿 is:reply', 30, 0, null, null, { searchFilters: filters });
  assert.deepEqual(result.ids, [7]);
  assert.equal(state.orderedSelects, 1);
  assert.equal(state.candidateSelects, 0);
});

test('詳細検索はどちらも制限時間を超えたら従来の再実行で同じ結果を返す', async () => {
  const { adapter, state } = adapterWithAdvancedPlan({ orderedFail: 'timeout', candidateFail: 'timeout' });
  const result = await adapter.searchPostIds('テスト投稿 is:reply', 30, 0, null, null, { searchFilters: filters });
  assert.deepEqual(result.ids, [5]);
  assert.equal(state.fallbackSelects, 2);
});

test('詳細検索のタイムアウト以外のエラーはそのまま伝播する', async () => {
  const { adapter, state } = adapterWithAdvancedPlan({ orderedFail: 'timeout', candidateFail: 'other' });
  await assert.rejects(
    () => adapter.searchPostIds('テスト投稿 is:reply', 30, 0, null, null, { searchFilters: filters }),
    (error) => error.code === 'XX000',
  );
  assert.equal(state.fallbackSelects, 0);
});

test('グループ内詳細検索はグループごとの順序走査と競走する', async () => {
  const { adapter, state } = adapterWithAdvancedPlan({ candidateDelayMs: 50 });
  const result = await adapter.searchGroupPostIds(1000, 'テスト投稿 is:reply', { limit: 30, searchFilters: filters });
  assert.deepEqual(result.ids, [7]);
  assert.ok(state.orderedSql[0].includes('CROSS JOIN LATERAL'));
  assert.ok(state.orderedSql[0].includes('p.group_id = gm.group_id'));
  assert.equal(state.candidateSelects, 0);
});

test('グループ内単純検索は候補確認に ILIKE、順序走査に位置判定を使う', async () => {
  const { adapter, state } = adapterWithAdvancedPlan({ orderedFail: 'timeout', candidateDelayMs: 20 });
  const result = await adapter.searchGroupPostIds(1000, 'ねこ', { limit: 30 });
  assert.deepEqual(result.ids, [7]);
  assert.ok(state.candidateSql[0].includes('p.view_content ILIKE $2'));
  assert.ok(state.orderedSql[0].includes('position($2 in p.view_content_lower) > 0'));
  assert.ok(state.orderedSql[0].includes('CROSS JOIN LATERAL'));
});

test('詳細検索は候補確認が索引を使えない形なら実行せず順序走査だけを使う', async () => {
  const { adapter, state } = adapterWithAdvancedPlan({
    candidatePlan: 'Seq Scan on posts',
    orderedDelayMs: 30,
    candidateDelayMs: 50,
  });
  const mediaFilters = parsePostSearchQuery('has:media');
  const result = await adapter.searchPostIds('has:media', 30, 0, null, null, { searchFilters: mediaFilters });
  assert.deepEqual(result.ids, [7]);
  assert.equal(state.orderedSelects, 1);
  assert.equal(state.candidateSelects, 0);
  assert.ok(state.orderedSql[0].includes('(search_flags & 1) <> 0'));
  // 次回は順序走査だけを再利用し、候補確認の計画も見ない。
  const again = await adapter.searchPostIds('has:media', 30, 0, null, null, { searchFilters: mediaFilters });
  assert.deepEqual(again.ids, [7]);
  assert.equal(state.orderedSelects, 2);
  assert.equal(state.candidateExplains, 1);
});

test('位置判定の形は添付とリンクと引用も判定済みの列だけで判定する', () => {
  const cases = [
    ['has:media', '(search_flags & 1) <> 0'],
    ['-has:media', 'NOT ((search_flags & 1) <> 0)'],
    ['has:links', '(search_flags & 2) <> 0'],
    ['is:quote', '(repost_to IS NOT NULL AND (search_flags & 4) <> 0)'],
    ['is:repost', '(repost_to IS NOT NULL AND (search_flags & 4) = 0)'],
  ];
  for (const [query, expected] of cases) {
    const values = [];
    const { clauses } = buildPostSearchSql(parsePostSearchQuery(query), { values, alias: 'p', textForm: 'position' });
    assert.ok(clauses[0].includes(expected.replaceAll('search_flags', 'p.search_flags').replaceAll('repost_to', 'p.repost_to')), query);
    assert.ok(!clauses[0].includes('attachments'), query);
    assert.ok(!clauses[0].includes('content'), query);
  }
  // 候補確認の形は部分索引の条件と一致する従来の判定のままにする。
  const values = [];
  const { clauses } = buildPostSearchSql(parsePostSearchQuery('has:media'), { values });
  assert.ok(clauses[0].includes('jsonb_array_length'));
});

test('位置判定の形は小文字化済みの列だけを使い、否定でも真偽が変わらない形になる', () => {
  const values = [];
  const { clauses } = buildPostSearchSql(parsePostSearchQuery('ねこ -is:reply'), { values, alias: 'p', textForm: 'position' });
  assert.ok(clauses[0].includes('COALESCE(position($1 in p.view_content_lower), 0) > 0'));
  assert.ok(clauses[0].includes('position($1 in p.tags_search_text_lower) > 0'));
  assert.deepEqual(values, ['ねこ']);
});

function adapterWithSimplePlan({
  failMode = 'timeout',
  plan = 'Index Only Scan using idx_posts_search_ordered on posts',
  orderedDelayMs = 0,
  plainDelayMs = 0,
  substringDelayMs = 0,
  substringFailMode = 'ok',
  spacedDelayMs = 0,
  spacedFailMode = 'ok',
  plainFailMode = 'ok',
  plainFailTimes = Infinity,
  orderedFailTimes = Infinity,
  candidatePlan = 'Bitmap Heap Scan on posts',
  jpPlan = 'Seq Scan on post_search_jp_chars',
  spacedRows,
} = {}) {
  const adapter = new PostgresAdapter({});
  adapter._getTagRelations = async () => null;
  const state = {
    settings: [], orderedSelects: 0, plainSelects: 0, substringSelects: 0, spacedSelects: 0, explains: 0, candidateExplains: 0, jpExplains: 0,
    orderedSql: [], plainSql: [], substringSql: [], substringValues: [], spacedSql: [], spacedValues: [], cancels: [], releases: 0,
  };
  const pendingByPid = new Map();
  const cancelBackend = values => {
    state.cancels.push(values[0]);
    pendingByPid.get(values[0])?.();
    return { rows: [{ pg_cancel_backend: true }] };
  };
  let nextPid = 1000;
  const makeClient = () => {
    const client = {
      processID: nextPid++,
      async query(sql, values) {
        if (sql.includes('pg_cancel_backend')) return cancelBackend(values);
        if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [] };
        if (sql.startsWith('BEGIN;') || sql.startsWith('SET LOCAL')) {
          state.settings.push(sql);
          return { rows: [] };
        }
        if (sql.startsWith('EXPLAIN')) {
          if (sql.includes('post_search_jp_chars')) {
            state.jpExplains += 1;
            return { rows: [{ 'QUERY PLAN': jpPlan }] };
          }
          state.candidateExplains += 1;
          return { rows: [{ 'QUERY PLAN': candidatePlan }] };
        }
        if (sql.startsWith('SELECT')) {
          const spaced = sql.includes('nyaitter_search_spaced');
          const substring = !spaced && sql.includes('position(lower(') && sql.includes('ILIKE');
          const ordered = sql.includes('position(lower(') && !substring && !spaced;
          if (spaced) {
            state.spacedSelects += 1;
            state.spacedSql.push(sql);
            state.spacedValues.push(values);
          } else if (substring) {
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
          const delayMs = spaced ? spacedDelayMs : substring ? substringDelayMs : ordered ? orderedDelayMs : plainDelayMs;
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
          if (ordered && failMode !== 'ok' && state.orderedSelects <= orderedFailTimes) {
            const error = new Error(failMode === 'timeout' ? 'canceling statement due to statement timeout' : 'some other failure');
            error.code = failMode === 'timeout' ? '57014' : 'XX000';
            throw error;
          }
          if (spaced && spacedFailMode !== 'ok') {
            const error = new Error('canceling statement due to statement timeout');
            error.code = '57014';
            throw error;
          }
          if (!ordered && !substring && !spaced && plainFailMode !== 'ok' && state.plainSelects <= plainFailTimes) {
            const error = new Error('canceling statement due to statement timeout');
            error.code = '57014';
            throw error;
          }
          if (substring && substringFailMode !== 'ok') {
            const error = new Error('canceling statement due to statement timeout');
            error.code = '57014';
            throw error;
          }
          return { rows: spaced && spacedRows != null ? spacedRows : [{ id: 7, created_at: '2026-01-01T00:00:00.000Z' }] };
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
      if (sql.includes('pg_cancel_backend')) return cancelBackend(values);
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

function shortSearchBitmapPlan(rows, index = 'idx_posts_search_spaced_trgm') {
  return 'Bitmap Heap Scan on posts  (cost=1..10 rows=2 width=12)\n'
    + `  ->  Bitmap Index Scan on ${index}  (cost=0.00..1.00 rows=${rows} width=0)`;
}

test('希少な初回短語は順序走査せず候補を使い、0件をそのまま確定する', async () => {
  const { adapter, state } = adapterWithSimplePlan({
    candidatePlan: shortSearchBitmapPlan(24), spacedRows: [],
  });
  adapter._simpleSearchPlanCache = new Map([['simple\n冂冂\ns', {
    mode: 'ordered', timeoutMs: 10000, expiresAt: Date.now() + 60000,
  }]]);
  const result = await adapter.searchPostIds('冂冂', 30, 0);
  assert.deepEqual(result, { ids: [], has_more: false, next_cursor: null });
  assert.equal(state.candidateExplains, 1);
  assert.equal(state.spacedSelects, 1);
  assert.equal(state.orderedSelects, 0);
  assert.equal(state.plainSelects, 0);
});

test('多数の短語候補や別の索引、JSONタグ互換の語は短語専用の先行実行を使わない', async () => {
  const cases = [
    ['猫又', shortSearchBitmapPlan(19426)],
    ['猫又', shortSearchBitmapPlan(24, 'idx_some_other_search')],
    ['%_', shortSearchBitmapPlan(24)],
  ];
  for (const [term, candidatePlan] of cases) {
    const { adapter, state } = adapterWithSimplePlan({ candidatePlan, failMode: 'ok' });
    const result = await adapter.searchPostIds(term, 30, 0);
    assert.deepEqual(result.ids, [7]);
    assert.equal(state.orderedSelects, 1);
    assert.equal(state.spacedSelects, 0);
  }
});

test('多い候補は索引見積の後に順序形だけ使い、次の同じ初回は見積を繰り返さない', async () => {
  const { adapter, state } = adapterWithSimplePlan({
    candidatePlan: shortSearchBitmapPlan(19426), failMode: 'ok',
  });
  assert.deepEqual((await adapter.searchPostIds('猫又', 30, 0)).ids, [7]);
  adapter._simpleSearchCache.clear();
  assert.deepEqual((await adapter.searchPostIds('猫又', 30, 0)).ids, [7]);
  assert.equal(state.candidateExplains, 1);
  assert.equal(state.orderedSelects, 2);
  assert.equal(state.spacedSelects, 0);
});

test('希少と推定した短語候補が失敗した場合は重複再試行せず順序走査に切り替える', async () => {
  const { adapter, state } = adapterWithSimplePlan({
    candidatePlan: shortSearchBitmapPlan(24), failMode: 'ok', spacedFailMode: 'timeout',
  });
  const result = await adapter.searchPostIds('冂冂', 30, 0);
  assert.deepEqual(result.ids, [7]);
  assert.equal(state.candidateExplains, 1);
  assert.equal(state.spacedSelects, 1);
  assert.equal(state.orderedSelects, 1);
});

test('2文字の単純検索は順序走査が制限時間を超えたら文字間に 0 を挟んだ候補確認で同じ結果を返す', async () => {
  const { adapter, state } = adapterWithSimplePlan();
  const result = await adapter.searchPostIds('ねこ', 30, 0);
  assert.deepEqual(result.ids, [7]);
  assert.equal(state.explains, 0);
  assert.equal(state.orderedSelects, 1);
  assert.equal(state.spacedSelects, 1);
  assert.equal(state.plainSelects, 0);
  assert.deepEqual(state.spacedValues[0].slice(0, 2), ['%0ね0こ0%', 'ねこ']);
  assert.ok(state.spacedSql[0].includes('nyaitter_search_spaced'));
  assert.ok(state.settings.some((sql) => sql.includes('enable_bitmapscan')));
  assert.ok(state.settings.some((sql) => sql.includes('enable_seqscan')));
  assert.ok(state.settings.some((sql) => sql.includes('statement_timeout')));
  // 試行結果を再利用し、同じ深さの区分では試行を繰り返さない。
  adapter._simpleSearchCache.clear();
  const again = await adapter.searchPostIds('ねこ', 30, 30);
  assert.deepEqual(again.ids, [7]);
  assert.equal(state.explains, 0);
  assert.equal(state.orderedSelects, 1);
  assert.equal(state.spacedSelects, 2);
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
  assert.equal(state.explains, 0);
  assert.equal(state.orderedSelects, 2);
  assert.equal(state.plainSelects, 0);
});

test('単純検索の順序走査は部分文字列の位置判定で照合し、通常プランはパターン照合のまま', async () => {
  const { adapter, state } = adapterWithSimplePlan({ failMode: 'ok' });
  const result = await adapter.searchPostIds('ねこ', 30, 0);
  assert.deepEqual(result.ids, [7]);
  assert.equal(state.orderedSelects, 1);
  assert.equal(state.plainSelects, 0);
  assert.ok(state.orderedSql[0].includes('COALESCE(position(lower($1) in view_content_lower), 0) > 0'));
  assert.ok(state.orderedSql[0].includes('position(lower($1) in tags_search_text_lower) > 0'));
  assert.ok(!state.orderedSql[0].includes('ILIKE'));
});

test('2文字の単純検索は順序走査が失敗しても候補確認の結果を返す', async () => {
  const { adapter, state } = adapterWithSimplePlan({ failMode: 'other' });
  const result = await adapter.searchPostIds('ねこ', 30, 0);
  assert.deepEqual(result.ids, [7]);
  assert.equal(state.spacedSelects, 1);
  assert.equal(state.plainSelects, 0);
});

test('候補確認型プランでは通常プランが先に終われば順序走査を打ち切る', async () => {
  const { adapter, state } = adapterWithSimplePlan({
    failMode: 'ok',
    plan: 'Bitmap Heap Scan on posts',
    orderedDelayMs: 50,
    plainDelayMs: 0,
  });
  const result = await adapter.searchPostIds('ねこね', 30, 0);
  assert.deepEqual(result.ids, [7]);
  assert.equal(state.plainSelects, 1);
  assert.equal(state.orderedSelects, 1);
  assert.equal(state.cancels.length, 1);
  // 勝った方式を再利用し、次回は通常プランだけを実行する。
  adapter._simpleSearchCache.clear();
  const again = await adapter.searchPostIds('ねこね', 30, 0);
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
  const result = await adapter.searchPostIds('ねこね', 30, 0);
  assert.deepEqual(result.ids, [7]);
  assert.equal(state.plainSelects, 0);
  assert.equal(state.orderedSelects, 1);
  assert.equal(state.cancels.length, 0);
  adapter._simpleSearchCache.clear();
  const again = await adapter.searchPostIds('ねこね', 30, 0);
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
  const result = await adapter.searchPostIds('ねこね', 30, 0);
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
  const result = await adapter.searchPostIds('ねこね', 30, 0);
  assert.deepEqual(result.ids, [7]);
  assert.equal(state.plainSelects, 1);
  assert.equal(state.orderedSelects, 1);
  assert.equal(state.cancels.length, 1);
});

test('疎な部分文字列検索は閲覧者の全投稿を走査せず、候補の返信先の主キーで可視性を確認する', async () => {
  const db = new PostgresAdapter({});
  db._getTagRelations = async () => null;
  let parts;
  db._runSimpleSearchQuery = async (sql, values, ordered, orderedValues, candidate) => {
    parts = { sql, ordered, candidate };
    return [];
  };
  await db.searchPostIds('needleexact', 30, 0, null, 1);
  assert.match(parts.candidate.sql, /EXISTS \(SELECT 1 FROM posts parent_post WHERE parent_post\.id = posts\.reply_to AND parent_post\.user_id/);
  assert.doesNotMatch(parts.candidate.sql, /reply_to IN \(SELECT id FROM posts/);
  assert.match(parts.sql, /reply_to IN \(SELECT id FROM posts/);
  assert.match(parts.ordered, /reply_to IN \(SELECT id FROM posts/);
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
  assert.ok(state.substringSql[0].includes('COALESCE(position(lower($2) in view_content_lower), 0) > 0'));
  assert.ok(state.settings.some((sql) => sql.includes('enable_indexscan = off')));
  // 勝った方式を再利用し、次回は部分文字列プランだけを実行する。
  adapter._simpleSearchCache.clear();
  const again = await adapter.searchPostIds('tag999', 30, 0);
  assert.deepEqual(again.ids, [7]);
  assert.equal(state.explains, 0);
  assert.ok(state.candidateExplains >= 1);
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

test('単純検索のプラン選択はオフセットが変わっても同じ深さの区分で再利用する', async () => {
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
  adapter._simpleSearchCache.clear();
  const again = await adapter.searchPostIds('tag999', 30, 30);
  assert.deepEqual(again.ids, [7]);
  assert.equal(state.explains, 0);
  assert.ok(state.candidateExplains >= 1);
  assert.equal(state.substringSelects, 2);
  assert.equal(state.orderedSelects, 1);
  assert.equal(state.plainSelects, 0);
});

test('詳細検索の2文字の語は候補確認に文字間に 0 を挟んだ条件を足し、プラン選択をオフセット越しに再利用する', async () => {
  const { adapter, state } = adapterWithAdvancedPlan({ orderedFail: 'timeout', candidateDelayMs: 20 });
  const shortFilters = parsePostSearchQuery('ねこ is:reply');
  const result = await adapter.searchPostIds('ねこ is:reply', 30, 0, null, null, { searchFilters: shortFilters });
  assert.deepEqual(result.ids, [7]);
  assert.ok(state.candidateSql[0].includes('nyaitter_search_spaced'));
  assert.ok(state.candidateValues[0].includes('%0ね0こ0%'));
  assert.ok(!state.orderedSql[0].includes('nyaitter_search_spaced'));
  const again = await adapter.searchPostIds('ねこ is:reply', 30, 30, null, null, { searchFilters: shortFilters });
  assert.deepEqual(again.ids, [7]);
  assert.equal(state.orderedSelects, 1);
  assert.equal(state.candidateSelects, 2);
});

test('グループ内単純検索の2文字の語は候補確認に文字間に 0 を挟んだ条件を足す', async () => {
  const { adapter, state } = adapterWithAdvancedPlan({ orderedFail: 'timeout', candidateDelayMs: 20 });
  const result = await adapter.searchGroupPostIds(1000, 'ねこ', { limit: 30 });
  assert.deepEqual(result.ids, [7]);
  assert.ok(state.candidateSql[0].includes('nyaitter_search_spaced'));
  assert.ok(state.candidateValues[0].includes('%0ね0こ0%'));
});

test('ASCII 記号だけの語は符号化した候補確認で引き、大文字は小文字化して使う', async () => {
  const symbol = adapterWithSimplePlan();
  const symbolResult = await symbol.adapter.searchPostIds('!!', 30, 0);
  assert.deepEqual(symbolResult.ids, [7]);
  assert.equal(symbol.state.spacedSelects, 1);
  assert.deepEqual(symbol.state.spacedValues[0].slice(0, 2), ['%0Ꭱ0Ꭱ0%', '!!']);

  const upper = adapterWithSimplePlan();
  const upperResult = await upper.adapter.searchPostIds('XY', 30, 0);
  assert.deepEqual(upperResult.ids, [7]);
  assert.equal(upper.state.spacedSelects, 1);
  assert.deepEqual(upper.state.spacedValues[0].slice(0, 2), ['%0x0y0%', 'XY']);
});

test('記号や絵文字だけの短い語は符号化した候補確認で引く', async () => {
  const emoji = adapterWithSimplePlan();
  const result = await emoji.adapter.searchPostIds('🦄', 30, 0);
  assert.deepEqual(result.ids, [7]);
  assert.equal(emoji.state.spacedSelects, 1);
  assert.deepEqual(emoji.state.spacedValues[0].slice(0, 2), ['%0z1f984z0%', '🦄']);

  const mixed = adapterWithSimplePlan();
  const mixedResult = await mixed.adapter.searchPostIds('ね🦄', 30, 0);
  assert.deepEqual(mixedResult.ids, [7]);
  assert.equal(mixed.state.spacedSelects, 1);
  assert.deepEqual(mixed.state.spacedValues[0].slice(0, 2), ['%0ね0z1f984z0%', 'ね🦄']);

  const fullwidth = adapterWithSimplePlan();
  const fullwidthResult = await fullwidth.adapter.searchPostIds('！？', 30, 0);
  assert.deepEqual(fullwidthResult.ids, [7]);
  assert.deepEqual(fullwidth.state.spacedValues[0].slice(0, 2), ['%0zff01z0zff1fz0%', '！？']);
});

test('丸囲み文字や中点、全角大文字の短い語は符号化した候補確認で引く', async () => {
  const cases = [
    ['ⓐ', '%0z24d0z0%'],
    ['Ⓐ', '%0z24d0z0%'],
    ['ねⓐ', '%0ね0z24d0z0%'],
    ['・', '%0z30fbz0%'],
    ['ＡＢ', '%0ａ0ｂ0%'],
    ['ⅠⅡⅢ', '%0z2170z0z2171z0z2172z0%'],
  ];
  for (const [word, pattern] of cases) {
    const { adapter, state } = adapterWithSimplePlan();
    const result = await adapter.searchPostIds(word, 30, 0);
    assert.deepEqual(result.ids, [7], word);
    assert.equal(state.spacedSelects, 1, word);
    assert.equal(state.spacedValues[0][0], pattern, word);
    assert.ok(state.spacedValues[0].includes(word), word);
  }
  // 丸囲み大文字は小文字化されずに残る形も候補に含める。
  const circled = adapterWithSimplePlan();
  await circled.adapter.searchPostIds('Ⓐ', 30, 0);
  assert.deepEqual(circled.state.spacedValues[0].slice(0, 3), ['%0z24d0z0%', '%0z24b6z0%', 'Ⓐ']);
});

test('新しい文字体系の大文字の短い語は小文字化した形と元の形の両方で候補確認する', async () => {
  const { adapter, state } = adapterWithSimplePlan();
  const result = await adapter.searchPostIds('𐕰𐕱', 30, 0);
  assert.deepEqual(result.ids, [7]);
  assert.equal(state.spacedSelects, 1);
  assert.deepEqual(state.spacedValues[0].slice(0, 5), [
    '%0𐖗0𐖘0%', '%0𐖗0𐕱0%', '%0𐕰0𐖘0%', '%0𐕰0𐕱0%', '𐕰𐕱',
  ]);
});

test('3文字以上の絵文字列と空白を含む語は符号化した候補確認で引く', async () => {
  const emoji = adapterWithSimplePlan();
  const emojiResult = await emoji.adapter.searchPostIds('🦄🦄🦄', 30, 0);
  assert.deepEqual(emojiResult.ids, [7]);
  assert.equal(emoji.state.spacedSelects, 1);
  assert.deepEqual(emoji.state.spacedValues[0].slice(0, 2), ['%0z1f984z0z1f984z0z1f984z0%', '🦄🦄🦄']);

  const phrase = adapterWithSimplePlan();
  const phraseResult = await phrase.adapter.searchPostIds('ねこ いぬ', 30, 0);
  assert.deepEqual(phraseResult.ids, [7]);
  assert.equal(phrase.state.spacedSelects, 1);
  assert.deepEqual(phrase.state.spacedValues[0].slice(0, 2), ['%0ね0こ0Ꭰ0い0ぬ0%', 'ねこ いぬ']);

  const family = adapterWithSimplePlan();
  const familyResult = await family.adapter.searchPostIds('👨‍👩‍👧‍👦', 30, 0);
  assert.deepEqual(familyResult.ids, [7]);
  assert.equal(family.state.spacedSelects, 1);
  assert.ok(family.state.spacedValues[0][0].includes('0z1f468z0z200dz0z1f469z'));
});

test('OR を含む詳細検索の短い語はまとまりごとの候補条件を OR でつなぐ', async () => {
  const { adapter, state } = adapterWithAdvancedPlan({ orderedFail: 'timeout', candidateDelayMs: 20 });
  const filters = parsePostSearchQuery('ねこ OR 🦄');
  const result = await adapter.searchPostIds('ねこ OR 🦄', 30, 0, null, null, { searchFilters: filters });
  assert.deepEqual(result.ids, [7]);
  assert.ok(state.candidateSql[0].includes('nyaitter_search_spaced'));
  assert.ok(state.candidateValues[0].includes('%0ね0こ0%'));
  assert.ok(state.candidateValues[0].includes('%0z1f984z0%'));
  assert.ok(!state.orderedSql[0].includes('nyaitter_search_spaced'));
});

test('OR の片側が長い語でも短い語の候補条件を足す', async () => {
  const { adapter, state } = adapterWithAdvancedPlan({ orderedFail: 'timeout', candidateDelayMs: 20 });
  const filters = parsePostSearchQuery('ねこ OR テスト投稿');
  const result = await adapter.searchPostIds('ねこ OR テスト投稿', 30, 0, null, null, { searchFilters: filters });
  assert.deepEqual(result.ids, [7]);
  assert.ok(state.candidateSql[0].includes('nyaitter_search_spaced'));
  assert.ok(state.candidateValues[0].includes('%0ね0こ0%'));
  assert.ok(state.candidateValues[0].includes('%テスト投稿%'));
});

test('OR の片側が著者だけでも候補確認の条件をまとまりごとに分ける', async () => {
  const { adapter, state } = adapterWithAdvancedPlan({ orderedFail: 'timeout', candidateDelayMs: 20 });
  const filters = parsePostSearchQuery('ねこ OR from:#100');
  filters.tokens.find((token) => token.type === 'from').userId = 100;
  const result = await adapter.searchPostIds('ねこ OR from:#100', 30, 0, null, null, { searchFilters: filters });
  assert.deepEqual(result.ids, [7]);
  assert.ok(state.candidateSql[0].includes('nyaitter_search_spaced'));
  assert.ok(state.candidateSql[0].includes('user_id = $'));
  assert.ok(state.candidateValues[0].includes('%0ね0こ0%'));
  assert.ok(state.candidateValues[0].includes(100));
});

test('OR の片側が否定だけでも短い語の候補条件を足す', async () => {
  const { adapter, state } = adapterWithAdvancedPlan({ orderedFail: 'timeout', candidateDelayMs: 20 });
  const filters = parsePostSearchQuery('ねこ OR -has:media');
  const result = await adapter.searchPostIds('ねこ OR -has:media', 30, 0, null, null, { searchFilters: filters });
  assert.deepEqual(result.ids, [7]);
  assert.ok(state.candidateSql[0].includes('nyaitter_search_spaced'));
  assert.ok(state.candidateSql[0].includes('NOT (CASE WHEN'));
  assert.ok(state.candidateValues[0].includes('%0ね0こ0%'));
});

test('空白が続く語の候補条件は空白だけの窓にしない', async () => {
  const { adapter, state } = adapterWithAdvancedPlan({ orderedFail: 'timeout', candidateDelayMs: 20 });
  const filters = parsePostSearchQuery('"        🦄🦄"');
  const result = await adapter.searchPostIds('"        🦄🦄"', 30, 0, null, null, { searchFilters: filters });
  assert.deepEqual(result.ids, [7]);
  assert.ok(state.candidateValues[0].some((value) => typeof value === 'string' && value.includes('0z1f984z')));
});

test('深い取得では順序走査がすぐ終われば候補確認を始めない', async () => {
  const { adapter, state } = adapterWithSimplePlan({
    failMode: 'ok',
    plan: 'Bitmap Heap Scan on posts',
    orderedDelayMs: 0,
    plainDelayMs: 0,
    substringDelayMs: 0,
  });
  const result = await adapter.searchPostIds('tag123', 30, 3000);
  assert.deepEqual(result.ids, [7]);
  assert.equal(state.orderedSelects, 1);
  assert.equal(state.substringSelects, 0);
  assert.equal(state.plainSelects, 0);
});

test('深い取得でも候補確認が先に終われば候補確認を採用する', async () => {
  const { adapter, state } = adapterWithSimplePlan({
    failMode: 'ok',
    plan: 'Bitmap Heap Scan on posts',
    orderedDelayMs: 300,
    substringDelayMs: 120,
    plainDelayMs: 0,
  });
  const result = await adapter.searchPostIds('tag123', 30, 3000);
  assert.deepEqual(result.ids, [7]);
  assert.equal(state.substringSelects, 1);
  assert.ok(state.cancels.length >= 1);
});

test('深い取得で文字間に 0 を挟んだ候補確認が失敗しても順序走査はやり直さない', async () => {
  const { adapter, state } = adapterWithSimplePlan({
    failMode: 'ok',
    orderedDelayMs: 300,
    spacedFailMode: 'timeout',
  });
  const result = await adapter.searchPostIds('!!', 30, 3000);
  assert.deepEqual(result.ids, [7]);
  assert.equal(state.spacedSelects, 1);
  assert.equal(state.orderedSelects, 1);
});

test('深い取得で候補確認が失敗しても順序走査はやり直さない', async () => {
  const { adapter, state } = adapterWithSimplePlan({
    failMode: 'ok',
    plan: 'Bitmap Heap Scan on posts',
    orderedDelayMs: 200,
    substringDelayMs: 0,
    substringFailMode: 'timeout',
    plainDelayMs: 0,
    plainFailMode: 'timeout',
  });
  const result = await adapter.searchPostIds('tag123', 30, 3000);
  assert.deepEqual(result.ids, [7]);
  assert.equal(state.orderedSelects, 1);
});

test('詳細検索の深い取得で候補確認が失敗しても順序走査はやり直さない', async () => {
  const { adapter, state } = adapterWithAdvancedPlan({
    orderedDelayMs: 300,
    candidateFail: 'timeout',
  });
  const result = await adapter.searchPostIds('テスト投稿 is:reply', 30, 3000, null, null, { searchFilters: filters });
  assert.deepEqual(result.ids, [7]);
  assert.equal(state.candidateSelects, 1);
  assert.equal(state.orderedSelects, 1);
  assert.equal(state.fallbackSelects, 0);
});

test('詳細検索の深い取得では文字間に 0 を挟んだ候補確認でも順序走査を予算で止めない', async () => {
  const { adapter, state } = adapterWithAdvancedPlan({
    orderedDelayMs: 250,
    candidateDelayMs: 800,
  });
  const shortFilters = parsePostSearchQuery('です');
  const startedAt = Date.now();
  const result = await adapter.searchPostIds('です', 30, 3000, null, null, { searchFilters: shortFilters });
  assert.deepEqual(result.ids, [7]);
  assert.equal(state.orderedSelects, 1);
  assert.equal(state.candidateSelects, 1);
  assert.ok(Date.now() - startedAt < 600);
});

test('他言語の大文字と私用領域の短い語は符号化した候補確認で引く', async () => {
  const cases = [
    ['ÄÖ', '%0ä0ö0%'],
    ['ΩЖ', '%0ω0ж0%'],
    ['', '%0ze000z0ze001z0%'],
  ];
  for (const [word, pattern] of cases) {
    const { adapter, state } = adapterWithSimplePlan();
    const result = await adapter.searchPostIds(word, 30, 0);
    assert.deepEqual(result.ids, [7], word);
    assert.equal(state.spacedSelects, 1, word);
    assert.deepEqual(state.spacedValues[0].slice(0, 2), [pattern, word], word);
  }
  // 小文字化が1文字に閉じない語は候補条件を作らない。
  const dotted = adapterWithSimplePlan({ failMode: 'ok' });
  const dottedResult = await dotted.adapter.searchPostIds('İİ', 30, 0);
  assert.deepEqual(dottedResult.ids, [7]);
  assert.equal(dotted.state.spacedSelects, 0);
});

test('深い取得では文字間に 0 を挟んだ候補確認を短時間の試行で打ち切る', async () => {
  const { adapter, state } = adapterWithSimplePlan({
    failMode: 'ok',
    orderedDelayMs: 300,
    spacedDelayMs: 800,
  });
  const startedAt = Date.now();
  const result = await adapter.searchPostIds('の', 30, 3000);
  assert.deepEqual(result.ids, [7]);
  assert.equal(state.orderedSelects, 1);
  assert.equal(state.spacedSelects, 1);
  assert.ok(state.cancels.length >= 1);
  assert.ok(Date.now() - startedAt < 600);
});

test('詳細検索の浅い取得で候補確認の試行と競合した順序走査は単独でやり直す', async () => {
  const { adapter, state } = adapterWithAdvancedPlan({
    orderedFail: 'timeout',
    orderedFailTimes: 1,
    candidateDelayMs: 3000,
  });
  const shortFilters = parsePostSearchQuery('の has:media');
  const startedAt = Date.now();
  const result = await adapter.searchPostIds('の has:media', 30, 0, null, null, { searchFilters: shortFilters });
  assert.deepEqual(result.ids, [7]);
  assert.equal(state.candidateSelects, 1);
  assert.equal(state.orderedSelects, 2);
  assert.equal(state.fallbackSelects, 0);
  assert.ok(Date.now() - startedAt < 2500);
});

test('詳細検索の再実行フォールバックにも制限時間を置く', async () => {
  const { adapter, state } = adapterWithAdvancedPlan({ orderedFail: 'timeout', candidateFail: 'timeout' });
  const result = await adapter.searchPostIds('テスト投稿 is:reply', 30, 0, null, null, { searchFilters: filters });
  assert.deepEqual(result.ids, [5]);
  assert.equal(state.fallbackSelects, 2);
  assert.ok(state.settings.some((sql) => sql.includes('enable_indexscan = off') && sql.includes("statement_timeout = '10000ms'")));
});


test('単純検索は競走が全て制限時間で終わったら通常プランを本来の上限で引き直す', async () => {
  const { adapter, state } = adapterWithSimplePlan({
    failMode: 'timeout',
    orderedFailTimes: 1,
    plan: 'Bitmap Heap Scan on posts',
    plainFailMode: 'timeout',
    plainFailTimes: 1,
    substringFailMode: 'timeout',
  });
  const result = await adapter.searchPostIds('tag123', 30, 3000);
  assert.deepEqual(result.ids, [7]);
  // 競走は2本（順序走査＋部分文字列の候補確認）で、どちらも時間切れのため
  // 通常プランを1回試し、それも時間切れなら順序走査で引き直す。
  assert.equal(state.plainSelects, 1);
  assert.equal(state.orderedSelects, 2);
});

test('単純検索は候補確認があっても競走を2本に抑え、通常プランを同時に走らせない', async () => {
  const { adapter, state } = adapterWithSimplePlan({
    failMode: 'ok',
    plan: 'Bitmap Heap Scan on posts',
    orderedDelayMs: 80,
    plainDelayMs: 0,
    substringDelayMs: 120,
  });
  const result = await adapter.searchPostIds('tag999', 30, 0);
  assert.deepEqual(result.ids, [7]);
  assert.equal(state.orderedSelects, 1);
  assert.equal(state.substringSelects, 1);
  assert.equal(state.plainSelects, 0, '通常プランは競走に加わらない');
  // Winner returns without waiting for the loser's cancellation connection.
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(state.cancels.length >= 1, '負けた候補確認は打ち切られる');
});

test('候補確認の EXPLAIN 結果はキャッシュされ、詳細検索で競走をやり直しても再実行しない', async () => {
  const { adapter, state } = adapterWithAdvancedPlan({ orderedFail: 'timeout', candidateDelayMs: 20 });
  const first = await adapter.searchPostIds('テスト投稿 is:reply', 30, 0, null, null, { searchFilters: filters });
  assert.deepEqual(first.ids, [7]);
  assert.equal(state.candidateExplains, 1);
  // プランキャッシュが冷え直して同じ条件を競走し直しても、EXPLAIN は再利用する。
  adapter._advancedSearchPlanCache.clear();
  const second = await adapter.searchPostIds('テスト投稿 is:reply', 30, 0, null, null, { searchFilters: filters });
  assert.deepEqual(second.ids, [7]);
  assert.equal(state.candidateExplains, 1);
});

test('検索の同時実行はセマフォの上限で抑えられ、待機した検索も順に実行される', async () => {
  const adapter = new PostgresAdapter({ searchMaxConcurrent: 2 });
  let active = 0;
  let maxActive = 0;
  let ran = 0;
  const run = async () => {
    await adapter._acquireSearchSlot();
    try {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 15));
      ran += 1;
    } finally {
      active -= 1;
      adapter._releaseSearchSlot();
    }
  };
  await Promise.all([run(), run(), run(), run(), run()]);
  assert.equal(ran, 5);
  assert.equal(maxActive, 2);
  assert.equal(adapter._searchActiveSlots, 0);
});

test('単純検索は検索枠を取って実行し、終わると解放する', async () => {
  const { adapter } = adapterWithSimplePlan({ failMode: 'ok' });
  let acquired = 0;
  let released = 0;
  const acquire = adapter._acquireSearchSlot.bind(adapter);
  const release = adapter._releaseSearchSlot.bind(adapter);
  adapter._acquireSearchSlot = async () => { acquired += 1; return acquire(); };
  adapter._releaseSearchSlot = () => { released += 1; return release(); };
  const result = await adapter.searchPostIds('ねこ', 30, 0);
  assert.deepEqual(result.ids, [7]);
  assert.equal(acquired, 1);
  assert.equal(released, 1);
  assert.equal(adapter._searchActiveSlots, 0);
});

test('単純検索は採用済みの通常プランが制限時間を超えたら順序走査で引き直す', async () => {
  const { adapter, state } = adapterWithSimplePlan({
    failMode: 'ok',
    plan: 'Bitmap Heap Scan on posts',
    orderedDelayMs: 50,
    plainDelayMs: 0,
  });
  const first = await adapter.searchPostIds('ねこね', 30, 0);
  assert.deepEqual(first.ids, [7]);
  assert.equal(state.plainSelects, 1);
  // 次回は通常プランだけが制限時間を超える状態にする。
  adapter._simpleSearchCache.clear();
  const failing = adapterWithSimplePlan({
    failMode: 'ok',
    plan: 'Bitmap Heap Scan on posts',
    plainFailMode: 'timeout',
    plainFailTimes: 1,
  });
  failing.adapter._simpleSearchPlanCache = adapter._simpleSearchPlanCache;
  const second = await failing.adapter.searchPostIds('ねこね', 30, 0);
  assert.deepEqual(second.ids, [7]);
  assert.equal(failing.state.plainSelects, 1);
  assert.equal(failing.state.orderedSelects, 1);
});

test('詳細検索は再実行も制限時間を超えたら順序走査で引き直す', async () => {
  const { adapter, state } = adapterWithAdvancedPlan({
    orderedFail: 'timeout',
    orderedFailTimes: 1,
    candidateFail: 'timeout',
    fallbackFailTimes: 2,
  });
  const result = await adapter.searchPostIds('テスト投稿 is:reply', 30, 0, null, null, { searchFilters: filters });
  assert.deepEqual(result.ids, [7]);
  assert.equal(state.fallbackSelects, 2);
  assert.equal(state.orderedSelects, 2);
});

function exactJpAdapter({ measured, knownPair, knownPairFailure, countFailure, estimatedRows = 12, exactRows = [], failExact = false, failOrdered = false } = {}) {
  const adapter = new PostgresAdapter({});
  adapter._getTagRelations = async () => null;
  const statements = [];
  const timeout = () => Object.assign(new Error('statement timeout'), { code: '57014' });
  const client = {
    async query(sql, values) {
      statements.push({ sql, values });
      if (sql.startsWith('EXPLAIN')) return { rows: [{ 'QUERY PLAN':
        'Bitmap Heap Scan on post_search_jp_chars  (cost=1..10 rows=2 width=8)\n'
        + `  ->  Bitmap Index Scan on idx_post_search_jp_chars  (cost=0.00..1.00 rows=${estimatedRows} width=0)` }] };
      if (sql.includes('AS measured')) {
        if (countFailure) throw Object.assign(new Error('optional probe failed'), { code: countFailure });
        if (knownPair && sql.includes('pg_catalog.pg_stats')) return { rows: [{ measured: null, known: true }] };
        if (knownPairFailure && sql.startsWith('SELECT count(*)')) throw Object.assign(new Error('known pair probe failed'), { code: knownPairFailure });
        return { rows: measured === undefined ? [] : [{ measured }] };
      }
      if (sql.startsWith('WITH jp_matches')) {
        if (failExact) throw timeout();
        return { rows: exactRows };
      }
      if (sql.startsWith('SELECT') && sql.includes('position(lower(')) {
        if (failOrdered) throw timeout();
        return { rows: [{ id: 7, created_at: '2026-01-01T00:00:00.000Z' }] };
      }
      return { rows: [] };
    },
    release() {},
  };
  adapter.pool = { connect: async () => client, query: (...args) => client.query(...args) };
  return { adapter, statements };
}

test('単字の希少候補は狭い索引から主キー参照し、0件でも投稿の順序全走査をしない', async () => {
  const { adapter, statements } = exactJpAdapter();
  const result = await adapter.searchPostIds('冂', 30, 0, null, 1);
  assert.deepEqual(result, { ids: [], has_more: false, next_cursor: null });
  const exact = statements.find(entry => entry.sql.startsWith('WITH jp_matches'));
  assert.ok(exact);
  assert.equal(exact.values[0], '冂'.codePointAt(0) - 12288);
  assert.equal(exact.values[1], '冂');
  assert.match(exact.sql, /CROSS JOIN LATERAL/);
  assert.match(exact.sql, /posts\.id = jp_matches\.post_id/);
  assert.match(exact.sql, /position\(lower\(\$2\) in view_content_lower\)/);
  assert.ok(!statements.some(entry => entry.sql.startsWith('SELECT') && entry.sql.includes('position(lower(')));
});

test('単字の多数候補は順序走査だけを行い、候補集合を読み込まない', async () => {
  const { adapter, statements } = exactJpAdapter({ estimatedRows: 90453 });
  assert.deepEqual((await adapter.searchPostIds('猫', 30, 0, null, 1)).ids, [7]);
  assert.equal(statements.filter(entry => entry.sql.startsWith('SELECT') && entry.sql.includes('position(lower(')).length, 1);
  assert.ok(!statements.some(entry => entry.sql.startsWith('WITH jp_matches')));
});

test('大きなコーパスの既定密度: 統計にない単字だけ実数を上限付きで確認し、空集合でも検索自体は省かない', async () => {
  for (const measured of [0, 511, 512, 513, null, undefined]) {
    const { adapter, statements } = exactJpAdapter({ estimatedRows: 8100, measured });
    const useExact = Number.isInteger(measured) && measured <= 512;
    const found = await adapter.searchPostIds('鰮', 30, 0, null, 1);
    assert.deepEqual(found.ids, useExact ? [] : [7]);
    const probes = statements.filter(x => x.sql.includes('AS measured'));
    assert.equal(probes.length, 1);
    assert.match(probes[0].sql, /CASE WHEN [^]+most_common_elems[^]+THEN NULL ELSE/);
    assert.match(probes[0].sql, /LIMIT 513/);
    assert.equal(statements.filter(x => x.sql.startsWith('WITH jp_matches')).length, useExact ? 1 : 0);
    adapter._simpleSearchCache.clear();
    await adapter.searchPostIds('鰮', 30, 0, null, 1);
    assert.equal(statements.filter(x => x.sql.includes('AS measured')).length, 1);
  }
});
test('密な推定の2字も順序や隣接を変えずに文字共起の実数だけでプランを選ぶ', async () => {
  const { adapter, statements } = exactJpAdapter({ estimatedRows: 8100, measured: 0 });
  assert.deepEqual((await adapter.searchPostIds('技鰯', 30, 0, null, 1)).ids, []);
  const probe = statements.find(x => x.sql.includes('AS measured'));
  const tokens = [...'技鰯'].map(c => c.codePointAt(0)-12288).sort((a,b)=>a-b);
  assert.deepEqual(probe.values, [tokens, tokens]);
  const exact = statements.find(x => x.sql.startsWith('WITH jp_matches'));
  assert.deepEqual(exact.values.slice(0,2),[tokens, '技鰯']);
  assert.match(exact.sql,/position\(lower\(\$2\) in view_content_lower\)/);
});
test('統計が両字を既知としても共起の偏りを短時間・上限付きで確認する', async () => {
  for (const measured of [0, 513]) {
    const { adapter, statements } = exactJpAdapter({ estimatedRows:20000, measured, knownPair:true });
    const out = await adapter.searchPostIds('技暮', 30, 0, null, 1);
    assert.deepEqual(out.ids, measured === 0 ? [] : [7]);
    const count = statements.find(x => x.sql.startsWith('SELECT count(*)::int AS measured'));
    assert.ok(count);
    assert.match(count.sql,/LIMIT 513/);
    assert.ok(statements.some(x => x.sql.includes("statement_timeout = '40ms'")));
    if (measured === 0) assert.ok(statements.some(x => x.sql.startsWith('WITH jp_matches')));
  }
  const { adapter, statements } = exactJpAdapter({ estimatedRows: 20000, knownPair: true, knownPairFailure: '57014' });
  assert.deepEqual((await adapter.searchPostIds('技暮', 30, 0, null, 1)).ids, [7]);
  assert.ok(!statements.some(x => x.sql.startsWith('WITH jp_matches')));
});
test('任意の索引密度確認ができない場合は元の順序検索を実行する', async () => {
  for (const countFailure of ['42501', '57014']) {
    const { adapter, statements } = exactJpAdapter({ estimatedRows: 8100, countFailure });
    assert.deepEqual((await adapter.searchPostIds('鰮', 30, 0, null, 1)).ids,[7]);
    assert.ok(statements.some(x => x.sql.includes('AS measured')));
    assert.ok(!statements.some(x => x.sql.startsWith('WITH jp_matches')));
  }
});

test('単字の確定プランが時間切れなら全件再走査なしで既存の混雑エラーを返す', async () => {
  for (const options of [{ failExact: true }, { estimatedRows: 90453, failOrdered: true }]) {
    const { adapter, statements } = exactJpAdapter(options);
    await assert.rejects(adapter.searchPostIds('冂', 30, 0, null, 1), error => error.statusCode === 503);
    assert.equal(statements.filter(entry => entry.sql.startsWith('WITH jp_matches') || (entry.sql.startsWith('SELECT') && entry.sql.includes('position(lower('))).length, 1);
    assert.ok(!statements.some(entry => /statement_timeout = '30000ms'/.test(entry.sql)));
  }
});


test('初回の単字索引を通常の続きのカーソルでも使い、境界・閲覧条件を維持する', async () => {
  const firstRows = [
    {id: 43, created_at: '2026-01-01T00:00:00.000Z'},
    {id: 42, created_at: '2026-01-01T00:00:00.000Z'},
  ];
  const { adapter, statements } = exactJpAdapter({ exactRows: firstRows });
  const first = await adapter.searchPostIds('冂', 1, 0, null, 1);
  assert.ok(first.next_cursor);
  await adapter.searchPostIds('冂', 1, 0, null, 1, { cursor: first.next_cursor });
  const exact = statements.filter(entry => entry.sql.startsWith('WITH jp_matches'));
  assert.equal(exact.length, 2);
  const continuation = exact[1];
  assert.equal(continuation.values[0], '冂'.codePointAt(0) - 12288);
  assert.equal(continuation.values[1], '冂');
  assert.equal(new Date(continuation.values[2]).toISOString(), firstRows[0].created_at);
  assert.equal(continuation.values[3], firstRows[0].id);
  assert.equal(continuation.values[4], 2);
  assert.match(continuation.sql, /\(created_at, id\) < \(\$3, \$4\)/);
  assert.match(continuation.sql, /position\(lower\(\$2\) in view_content_lower\)/);
  assert.match(continuation.sql, /posts\.id = jp_matches\.post_id/);
  assert.match(continuation.sql, /ORDER BY matched\.created_at DESC, matched\.id DESC LIMIT \$5/);
  assert.ok(continuation.sql.includes('user_mutes'));
  assert.ok(continuation.sql.includes('follows'));
  assert.ok(continuation.sql.includes('scheduled_at'));
  assert.equal(statements.filter(e => e.sql.startsWith('EXPLAIN')).length, 1, 'the same token selectivity probe is reused');
  assert.ok(!statements.some(e => e.sql.startsWith('SELECT') && e.sql.includes('position(lower(')));
});

test('単字カーソルの初回アクセスも希少/密な形を適切に選び、時間切れを再走査しない', async () => {
  const cursor = { cursorCreatedAt: '2026-01-01T00:00:00.000Z', cursorId: 42 };
  for (const [opts, exact] of [[{}, true], [{estimatedRows: 90000}, false]]) {
    const { adapter, statements } = exactJpAdapter(opts);
    await adapter.searchPostIds('冂', 30, 0, null, 1, cursor);
    assert.equal(statements.filter(e => e.sql.startsWith('WITH jp_matches')).length, exact ? 1 : 0);
    assert.equal(statements.filter(e => e.sql.startsWith('SELECT') && e.sql.includes('position(lower(')).length, exact ? 0 : 1);
  }
  for (const opts of [{failExact: true}, {estimatedRows: 90000, failOrdered: true}]) {
    const { adapter, statements } = exactJpAdapter(opts);
    await assert.rejects(adapter.searchPostIds('冂', 30, 0, null, 1, cursor), error => error.statusCode === 503);
    assert.equal(statements.filter(e => e.sql.startsWith('WITH jp_matches') || (e.sql.startsWith('SELECT') && e.sql.includes('position(lower('))).length, 1);
    assert.ok(!statements.some(e => /statement_timeout = '30000ms'/.test(e.sql)));
  }
});

test('単字の拡張は通常カーソルのみで従来のoffset・ID・対象外の候補計画を変えない', async () => {
  const adapter = new PostgresAdapter({});
  adapter._getTagRelations = async () => null;
  const plans = [];
  adapter._runSimpleSearchQuery = async (_sql, _values, _orderedSql, _orderedValues, candidate) => {
    plans.push(candidate); return [];
  };
  for (const [query, extra] of [
    ['冂', {normalizedOffset: 100}],
    ['冂', {normalizedBeforeId: 42}],
    ['二字', {normalizedOffset: 100}],
    ['二字', {normalizedBeforeId: 42}],
    ['猫A', {decodedCursor: {createdAt:'2026-01-01T00:00:00.000Z', id:42}}],
    ['三文字', {decodedCursor: {createdAt:'2026-01-01T00:00:00.000Z', id:42}}],
    ['%_', {decodedCursor: {createdAt:'2026-01-01T00:00:00.000Z', id:42}}],
    ['猫', {decodedCursor: {createdAt:'2026-01-01T00:00:00.000Z', id:42}, cursorTier:0}],
  ]) {
    plans.length = 0;
    await adapter._searchSimplePostIdsUncached(query, {normalizedLimit:30, normalizedOffset:0, normalizedBeforeId:null, decodedCursor:null, cursorTier:null, viewerId:1, ...extra});
    assert.ok(plans.every(p => !p?.sparseProbe?.exactSearch && !p?.jpPairProbe), query);
  }
});

test('希少な2字は136の文字集合ANDと厳密な連続部分文字列条件で初回・カーソルを引く', async () => {
  const rows = [{id:43,created_at:'2026-01-01T00:00:00.000Z'}, {id:42,created_at:'2026-01-01T00:00:00.000Z'}];
  const {adapter,statements}=exactJpAdapter({estimatedRows:2,exactRows:rows});
  const term='冂龘';
  const first=await adapter.searchPostIds(term,1,0,null,1);
  assert.ok(first.next_cursor);
  await adapter.searchPostIds(term,1,0,null,1,{cursor:first.next_cursor});
  const exact=statements.filter(e=>e.sql.startsWith('WITH jp_matches'));
  assert.equal(exact.length,2);
  const codes=[...term].map(ch=>ch.codePointAt(0)-12288).sort((a,b)=>a-b);
  for(const entry of exact){
    assert.match(entry.sql,/chars @> \$1::smallint\[\]/);
    assert.deepEqual(entry.values[0],codes);
    assert.equal(entry.values[1],term);
    assert.match(entry.sql,/position\(lower\(\$2\) in view_content_lower\)/);
    assert.match(entry.sql,/position\(lower\(\$2\) in tags_search_text_lower\)/);
    assert.match(entry.sql,/posts\.id = jp_matches\.post_id/);
    assert.match(entry.sql,/group_id IS NULL/);
    assert.ok(entry.sql.includes('user_mutes'));
    assert.ok(entry.sql.includes('follows'));
    assert.ok(entry.sql.includes('scheduled_at'));
  }
  assert.match(exact[1].sql,/\(created_at, id\) < \(\$3, \$4\)/);
  assert.equal(exact[1].values[3],43);
  assert.equal(statements.filter(e=>e.sql.startsWith('EXPLAIN')).length,1);
  assert.ok(!statements.some(e=>e.sql.startsWith('SELECT') && e.sql.includes('position(lower(')));
});

test('2字の同一文字は1文字集合で候補を引くが2字の厳密一致を省かない',async()=>{
  const {adapter,statements}=exactJpAdapter({estimatedRows:0});
  assert.deepEqual((await adapter.searchPostIds('冂冂',30,0,null,1)).ids,[]);
  const exact=statements.find(e=>e.sql.startsWith('WITH jp_matches'));
  assert.ok(exact);
  assert.equal(exact.values[0],'冂'.codePointAt(0)-12288);
  assert.equal(exact.values[1],'冂冂');
  assert.match(exact.sql,/position\(lower\(\$2\) in view_content_lower\)/);
  assert.ok(!statements.some(e=>e.sql.startsWith('SELECT') && e.sql.includes('position(lower(')));
});

test('2字共起が密なときは元のspaced見積を保持し、隣接語の希少を無視しない',async()=>{
  const jpPlan='Bitmap Heap Scan on post_search_jp_chars  (cost=1..10 rows=2 width=8)\n'
       +'  ->  Bitmap Index Scan on idx_post_search_jp_chars  (cost=0.00..1.00 rows=9000 width=0)';
  const {adapter,state}=adapterWithSimplePlan({jpPlan,candidatePlan:shortSearchBitmapPlan(24),spacedRows:[]});
  assert.deepEqual((await adapter.searchPostIds('猫又',30,0,null,1)).ids,[]);
  assert.equal(state.jpExplains,1);
  assert.equal(state.candidateExplains,1);
  assert.equal(state.spacedSelects,1);
  assert.equal(state.orderedSelects,0);
  adapter._simpleSearchCache.clear();
  assert.deepEqual((await adapter.searchPostIds('猫又',30,0,null,1)).ids,[]);
  assert.equal(state.jpExplains,1,'共起候補数の見積も再利用');
});

test('疎な2字の確定索引時間切れは元の広い順序形で再走査しない',async()=>{
  const {adapter,statements}=exactJpAdapter({estimatedRows:2,failExact:true});
  await assert.rejects(adapter.searchPostIds('冂龘',30,0,null,1),e=>e.statusCode===503);
  assert.equal(statements.filter(e=>e.sql.startsWith('WITH jp_matches')).length,1);
  assert.ok(!statements.some(e=>e.sql.startsWith('SELECT') && e.sql.includes('position(lower(')));
  assert.ok(!statements.some(e=>/statement_timeout = '30000ms'/.test(e.sql)));
});

test('関連語検索の両段は疎な日本語候補を別々に絞り、続きでも厳密一致・閲覧条件を保つ', async () => {
  const { adapter, statements } = exactJpAdapter({estimatedRows: 2, exactRows: [
    {id:43,created_at:'2026-01-01T00:00:00.000Z'},
  ]});
  adapter._getTagRelations = async () => require('../../utils/relatedWords').buildTagRelations([
    ['冂龘','鿿龘','鼐鼑'],['冂龘','鿿龘','鼐鼑'],
  ]);
  const result = await adapter.searchPostIds('冂龘', 1, 0, null, 1);
  assert.deepEqual(result.ids,[43]);
  assert.ok(result.next_cursor);
  const exact = statements.filter(e=>e.sql.startsWith('WITH jp_matches'));
  assert.equal(exact.length,2);
  assert.match(exact[0].sql,/chars @> \$1::smallint\[\]/);
  assert.equal(exact[0].values[1],'冂龘');
  assert.match(exact[1].sql,/chars @> \$1::smallint\[\] OR chars @> \$2::smallint\[\]/);
  assert.equal(exact[1].values[2],'冂龘');
  assert.match(exact[1].sql,/AND NOT \(COALESCE\(position\(lower\(\$3\) in view_content_lower\)/);
  for (const e of exact) {
    assert.match(e.sql,/posts\.id = jp_matches\.post_id/);
    assert.match(e.sql,/group_id IS NULL/);
    assert.ok(e.sql.includes('user_mutes'));
    assert.ok(e.sql.includes('follows'));
    assert.ok(e.sql.includes('scheduled_at'));
  }
  await adapter.searchPostIds('冂龘',1,0,null,1,{cursor:result.next_cursor});
  const cont = statements.filter(e=>e.sql.startsWith('WITH jp_matches')).slice(2);
  assert.equal(cont.length,2);
  assert.match(cont[0].sql,/\(created_at, id\) < \(\$3, \$4\)/);
  assert.equal(cont[0].values[3],43);
  assert.doesNotMatch(cont[1].sql,/\(created_at, id\) </);
});

test('日本語OR候補の見積は全索引分の和を使い、密な段を疎と誤分類しない', async () => {
  const adapter = new PostgresAdapter({});
  const probe = await adapter._probeSearchBitmapPlan(async()=>({rows:[
    {'QUERY PLAN':'Bitmap Heap Scan on post_search_jp_chars  (cost=1..10 rows=900 width=8)'},
    {'QUERY PLAN':'  -> BitmapOr (cost=1..2 rows=900 width=0)'},
    {'QUERY PLAN':'       -> Bitmap Index Scan on idx_post_search_jp_chars  (cost=0.00..1.00 rows=20 width=0)'},
    {'QUERY PLAN':'       -> Bitmap Index Scan on idx_post_search_jp_chars  (cost=0.00..1.00 rows=900 width=0)'},
  ]}),'jp-or','SELECT post_id FROM post_search_jp_chars',[]);
  assert.equal(probe.usesJpBitmap,true);
  assert.equal(probe.jpIndexRows,920);
});

test('正規化後も一文字の検索は関連語コーパスを読み込まない', async () => {
  const {adapter} = exactJpAdapter();
  let loads = 0;
  adapter._getTagRelations = async()=>{++loads;return null;};
  await adapter.searchPostIds('冂',30,0,null,1);
  assert.equal(loads,0);
  await adapter.searchPostIds('冂龘',30,0,null,1);
  assert.equal(loads,1);
});

test('関連語候補のSQLは肯定する語だけを束縛し、否定語を厳密条件に残す', async () => {
  const adapter = new PostgresAdapter({});
  const {buildTagRelations} = require('../../utils/relatedWords');
  for (const [q, related, mode] of [
    ['冂龘',['鿿龘','鼐鼑'],'spaced'],
    ['alpha',['bravo','charlie'],'substring'],
    ['alpha',['鿿龘','鼐鼑'],'spaced'],
  ]) {
    adapter._getTagRelations = async()=>buildTagRelations([ [q,...related], [q,...related] ]);
    const candidates=[];
    adapter._runSimpleSearchQuery=async (_sql,_values,_orderedSql,_orderedValues,candidate)=>{
      candidates.push(candidate);return [];
    };
    await adapter._searchSimplePostIdsUncached(q,{normalizedLimit:30,normalizedOffset:0,normalizedBeforeId:null,decodedCursor:null,cursorTier:null,viewerId:1});
    assert.equal(candidates.length,2);
    const tier=candidates[1];
    assert.equal(tier.mode,mode);
    const params = new Set([...tier.sql.matchAll(/\$(\d+)/g)].map(m=>Number(m[1])));
    assert.deepEqual([...params].sort((a,b)=>a-b),Array.from({length:tier.values.length},(_,i)=>i+1));
    assert.match(tier.sql,/AND NOT \(COALESCE\(position\(lower\(/);
    assert.equal(tier.values[2],q);
    if(mode==='substring') assert.deepEqual(tier.values.slice(0,2),['%ravo%','%harlie%']);
  }
});

test('語頭記号の疎候補は記号を保つ索引で0件を確定し、通常走査を開始しない', async () => {
  const { adapter, state } = adapterWithSimplePlan({candidatePlan: shortSearchBitmapPlan(24), spacedRows: []});
  adapter._simpleSearchPlanCache = new Map([['simple\n@fixtureabcdef\ns', {mode:'ordered',timeoutMs:10000,expiresAt:Date.now()+60000}]]);
  const result = await adapter.searchPostIds('@fixtureabcdef',51,0);
  assert.deepEqual(result,{ids:[],has_more:false,next_cursor:null});
  assert.equal(state.candidateExplains,1);
  assert.equal(state.spacedSelects,1);
  assert.equal(state.substringSelects,0);
  assert.equal(state.orderedSelects,0);
  assert.equal(state.plainSelects,0);
  assert.equal(state.spacedValues[0][1],'@fixtureabcdef');
  assert.equal(state.spacedValues[0][0],'@fixture');
  assert.match(state.spacedSql[0],/nyaitter_search_spaced\(lower\(\$1::text\)\)/);
  assert.match(state.spacedSql[0],/nyaitter_search_spaced/);
  assert.match(state.spacedSql[0],/position\(lower\(\$2\)/);
});

test('語頭記号の密候補、索引欠如、タグJSON互換語は従来計画のまま', async () => {
  for (const [word,plan] of [
    ['#fixtureabcdef',shortSearchBitmapPlan(7000)],
    ['@fixtureabcdef',shortSearchBitmapPlan(24,'idx_unrelated')],
    ['%fixtureabcdef',shortSearchBitmapPlan(24)],
    ['_fixtureabcdef',shortSearchBitmapPlan(24)],
    ['[fixtureabcdef',shortSearchBitmapPlan(24)],
    ['fixtureabcdef',shortSearchBitmapPlan(24)],
  ]) {
    const {adapter,state}=adapterWithSimplePlan({candidatePlan:plan,failMode:'ok'});
    assert.deepEqual((await adapter.searchPostIds(word,51,0)).ids,[7],word);
    assert.equal(state.spacedSelects,0,word);
    assert.equal(state.orderedSelects,1,word);
  }
});

test('語頭記号の疎候補が時間切れなら元の検索に戻り、同じ失敗を連続試行しない', async () => {
  const {adapter,state}=adapterWithSimplePlan({candidatePlan:shortSearchBitmapPlan(24),spacedFailMode:'timeout',failMode:'ok'});
  for(let i=0;i<2;i++){
    adapter._simpleSearchCache?.clear();
    assert.deepEqual((await adapter.searchPostIds('@fixtureabcdef',51,0)).ids,[7]);
  }
  assert.equal(state.spacedSelects,1);
  assert.equal(state.orderedSelects,2);
  assert.equal(state.candidateExplains,1);
});

test('語頭記号の疎候補はoffsetとcursorでも全検索語・閲覧条件・継続境界を保つ', async () => {
  const rows=[{id:7,created_at:'2026-01-01T00:00:00Z'},{id:6,created_at:'2025-12-31T00:00:00Z'}];
  const {adapter,state}=adapterWithSimplePlan({candidatePlan:shortSearchBitmapPlan(24),spacedRows:rows});
  const page=await adapter.searchPostIds('@fixtureabcdef',1,0,null,1);
  assert.ok(page.next_cursor);
  await adapter.searchPostIds('@fixtureabcdef',1,5,null,1);
  await adapter.searchPostIds('@fixtureabcdef',1,0,null,1,{cursor:page.next_cursor});
  assert.equal(state.spacedSelects,3);
  assert.equal(state.orderedSelects,0);
  assert.match(state.spacedSql[1],/OFFSET \$4/);
  assert.match(state.spacedSql[2],/\(created_at, id\) < \(\$3, \$4\)/);
  assert.ok(state.spacedSql.every(sql=>sql.includes('group_id IS NULL')&&sql.includes('users')));
  assert.ok(state.spacedValues.every(values=>values[1]==='@fixtureabcdef'));
  assert.equal(state.spacedValues[1][3],5);
  assert.equal(state.spacedValues[2][3],7);
});


test('関連語の語頭記号候補は各段の肯定語と否定する元語を正確に束縛する', async () => {
  const {adapter,state}=adapterWithSimplePlan({candidatePlan:shortSearchBitmapPlan(24),spacedRows:[]});
  const {buildTagRelations}=require('../../utils/relatedWords');
  adapter._getTagRelations=async()=>buildTagRelations([
    ['@tierfixtureab','@relatedprobea','@relatedprobeb'],
    ['@tierfixtureab','@relatedprobea','@relatedprobeb'],
  ]);
  const r=await adapter.searchPostIds('@tierfixtureab',51,0,null,1);
  assert.deepEqual(r.ids,[]);
  assert.equal(state.spacedSelects,2);
  assert.equal(state.orderedSelects,0);
  assert.match(state.spacedSql[1],/AND NOT \(COALESCE\(position\(lower\(/);
  assert.deepEqual(state.spacedValues[1].slice(2,5),['@tierfixtureab','@relatedprobea','@relatedprobeb']);
  for(const [i,sql] of state.spacedSql.entries()){
    const set=new Set([...sql.matchAll(/\$(\d+)/g)].map(m=>Number(m[1])));
    assert.deepEqual([...set].sort((a,b)=>a-b),Array.from({length:state.spacedValues[i].length},(_,j)=>j+1));
  }
});

test('疎の記号候補見積が古く実際に密なら順序走査が勝ち、次回の候補競走は抑える', async () => {
  const {adapter,state}=adapterWithSimplePlan({candidatePlan:shortSearchBitmapPlan(24),spacedDelayMs:80,orderedDelayMs:0,failMode:'ok'});
  const q='@hotdenseproto';
  assert.deepEqual((await adapter.searchPostIds(q,51,0)).ids,[7]);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(state.spacedSelects,1);
  assert.equal(state.orderedSelects,1);
  assert.ok(state.cancels.length>=1);
  adapter._simpleSearchCache.clear();
  assert.deepEqual((await adapter.searchPostIds(q,51,0)).ids,[7]);
  assert.equal(state.spacedSelects,1);
  assert.equal(state.orderedSelects,2);
  assert.equal(state.candidateExplains,1);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(state.releases,5); // probe, winner, loser, cancel connection, cached ordered
});

test('記号候補と順序走査の双方が時間切れなら既存の通常計画を使い、検索結果を失わない', async () => {
  const {adapter,state}=adapterWithSimplePlan({candidatePlan:shortSearchBitmapPlan(24),spacedFailMode:'timeout',failMode:'timeout'});
  assert.deepEqual((await adapter.searchPostIds('@fixtureabcdef',51,0)).ids,[7]);
  assert.equal(state.spacedSelects,1);
  assert.equal(state.orderedSelects,1);
  assert.equal(state.plainSelects,1);
});


test('単一接続でもrollback済みの失敗計画を解放し、待機側が同じ結果を返せる', {timeout:1000}, async () => {
  const adapter=new PostgresAdapter({});
  let active=false,releases=0,acquires=0;
  const queue=[];
  adapter.pool={async connect(){
    if(active)await new Promise(resolve=>queue.push(resolve));
    assert.equal(active,false);active=true;acquires++;
    return {async query(sql){
      if(sql==='first')throw Object.assign(new Error('statement timeout'),{code:'57014'});
      return {rows:sql==='second'?[{id:7}]:[]};
    },release(){assert.equal(active,true);active=false;releases++;queue.shift()?.();}};
  }};
  const winner=await adapter._raceSearchPlans([
    {mode:'leading-symbol',sql:'first',settings:'BEGIN',early:true},
    {mode:'ordered',sql:'second',settings:'BEGIN',early:false},
  ]);
  assert.equal(winner.mode,'ordered');assert.deepEqual(winner.rows,[{id:7}]);
  assert.equal(acquires,2);assert.equal(releases,2);assert.equal(active,false);assert.equal(queue.length,0);
});


test('取消接続が待つ間に先行が終了した場合は再利用PIDへ送信しない', {timeout:1000}, async () => {
  const adapter=new PostgresAdapter({});
  const queue=[];let active=false,cancels=0,releases=0;
  adapter.pool={async connect(){
    if(active)await new Promise(resolve=>queue.push(resolve));
    assert.equal(active,false);active=true;
    return {processID:123,async query(sql){
      if(sql.includes('pg_cancel_backend')){cancels++;throw new Error('late cancellation');}
      if(sql==='first'){await new Promise(resolve=>setTimeout(resolve,25));throw undefined;}
      if(sql==='second'){await new Promise(resolve=>setTimeout(resolve,10));return {rows:[{id:9}]};}
      return {rows:[]};
    },release(){assert.equal(active,true);active=false;releases++;queue.shift()?.();}};
  }};
  const winner=await adapter._raceSearchPlans([
    {mode:'substring',sql:'first',settings:'BEGIN',early:true,cancelAfterMs:5},
    {mode:'ordered',sql:'second',settings:'BEGIN',early:false},
  ]);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(winner.mode,'ordered');assert.deepEqual(winner.rows,[{id:9}]);
  assert.equal(cancels,0);assert.equal(releases,3);assert.equal(active,false);assert.equal(queue.length,0);
});

test('取消送信が失敗した場合は結果側を保ち、対象と取消接続を再利用しない', {timeout:1000}, async () => {
  const adapter=new PostgresAdapter({});let pid=0;
  const releases=[];
  adapter.pool={async connect(){const id=++pid;return {processID:id,async query(sql){
    if(sql==='first'){await new Promise(resolve=>setTimeout(resolve,40));return {rows:[{id:1}]};}
    if(sql==='second')return {rows:[{id:2}]};
    if(sql.includes('pg_cancel_backend'))throw undefined;
    return {rows:[]};
  },release(destroy){releases.push({id,destroy:Boolean(destroy)});}};}};
  const winner=await adapter._raceSearchPlans([
    {mode:'leading-symbol',sql:'first',settings:'BEGIN',early:true},
    {mode:'ordered',sql:'second',settings:'BEGIN',early:false},
  ]);
  await new Promise(resolve=>setTimeout(resolve,60));
  assert.equal(winner.mode,'ordered');assert.deepEqual(winner.rows,[{id:2}]);
  assert.deepEqual(releases.sort((a,b)=>a.id-b.id),[{id:1,destroy:true},{id:2,destroy:false},{id:3,destroy:true}]);
});

test('interactive ASCII suffix failure vacates its slot for the exact full word before the ordered scan completes', async () => {
  const { adapter, state } = adapterWithSimplePlan({
    failMode: 'ok', plan: 'Bitmap Heap Scan on posts', orderedDelayMs: 600,
    substringDelayMs: 20, substringFailMode: 'timeout', plainDelayMs: 8,
  });
  const before = Date.now();
  const result = await adapter.searchPostIds('Nyarkdown', 30, 0, null, 1);
  assert.deepEqual(result.ids, [7]);
  assert.ok(Date.now() - before < 300);
  assert.equal(state.substringSelects, 1);
  assert.equal(state.plainSelects, 1);
  assert.match(state.plainSql[0], /view_content ILIKE \$1/);
  assert.match(state.plainSql[0], /parent_post.id = posts.reply_to/);
  assert.equal(state.orderedSelects, 1);
  await new Promise(r => setTimeout(r, 30));
  assert.ok(state.cancels.length >= 1);
  adapter._simpleSearchCache.clear();
  const warm = await adapter.searchPostIds('Nyarkdown', 30, 0, null, 1);
  assert.deepEqual(warm.ids, [7]);
  assert.equal(state.substringSelects, 1, 'the previously successful exact plan starts first');
});
test('interactive ASCII high suffix index estimate skips the wasteful suffix scan, not the exact search', async () => {
  const plan = 'Bitmap Heap Scan on posts  (cost=0.00..10.00 rows=4 width=8)\n  -> Bitmap Index Scan on idx_posts_view_content_trgm  (cost=0.00..2.00 rows=50000 width=0)';
  const { adapter, state } = adapterWithSimplePlan({
    failMode: 'ok', orderedDelayMs: 600, candidatePlan: plan, plainDelayMs: 5
  });
  assert.deepEqual((await adapter.searchPostIds('Nyarkdown', 30, 0)).ids, [7]);
  assert.equal(state.substringSelects, 0);
  assert.equal(state.plainSelects, 1);
});
test('interactive ASCII has a shared bounded attempt budget and does not restart failed searches', async () => {
  const { adapter, state } = adapterWithSimplePlan({
    failMode: 'timeout', substringFailMode: 'timeout', plainFailMode: 'timeout',
  });
  const before = Date.now();
  await assert.rejects(adapter.searchPostIds('Nyarkdown', 30, 0), e => e.statusCode === 503);
  assert.ok(Date.now() - before < 1000);
  assert.equal(state.orderedSelects, 1);
  assert.equal(state.substringSelects, 1);
  assert.equal(state.plainSelects, 1);
  assert.ok(!state.settings.some(sql => sql.includes("statement_timeout = '10000ms'")));
  assert.equal(adapter._searchActiveSlots, 0);
});
test('timed search admission removes a queued waiter without leaking a slot', async () => {
  const { adapter } = adapterWithSimplePlan({ failMode: 'ok' });
  adapter.config.searchMaxConcurrent = 1;
  await adapter._acquireSearchSlot();
  await assert.rejects(adapter._acquireSearchSlot(Date.now() + 20), e => e.code === '57014');
  assert.equal(adapter._searchSlotWaiters.length,0);
  adapter._releaseSearchSlot();
  assert.equal(adapter._searchActiveSlots,0);
  await adapter._acquireSearchSlot(Date.now() + 100);
  adapter._releaseSearchSlot();
  assert.equal(adapter._searchActiveSlots,0);
});
test('expired race releases a late pool connection without starting its SQL', async () => {
  const db = new PostgresAdapter({});
  let connected = 0, released = 0, queried = 0;
  db.pool = { connect: async () => {
    await new Promise(r => setTimeout(r, 45));
    connected++;
    return { query: async () => { queried++; return {rows: []}; }, release() { released++; } };
  }};
  await assert.rejects(db._raceSearchPlans([{mode:'ordered', sql:'SELECT 1', early:true}],8,Date.now()+15), e => e.code === '57014' || e.failures?.length > 0);
  await new Promise(r => setTimeout(r, 70));
  assert.equal(connected,1);
  assert.equal(released,1);
  assert.equal(queried,0);
});

test('two positive short terms intersect candidate indexes and keep exact body/tag, ACL and cursor boundaries', async () => {
  const db=new PostgresAdapter({});
  const { encodePostCursor }=require('../../utils/postCursor');
  const captured=[];
  db._runShortConjunctionSearch=async ordered=>{captured.push(ordered);return[]};
  const filters=parsePostSearchQuery('猫 犬');
  await db.searchPostIds('猫 犬',30,0,null,1,{searchFilters:filters});
  const first=captured[0];
  assert.match(first.sql,/candidate_post/);
  assert.match(first.sql,/visible_post/);
  assert.match(first.indexed.jp.sql,/post_search_jp_chars WHERE chars @> \$1::smallint\[\]/);
  assert.deepEqual(first.indexed.jp.values[0],[...'猫犬'].map(c=>c.codePointAt(0)-12288).sort((a,b)=>a-b));
  assert.match(first.indexed.spaced.sql,/WITH text_matches AS MATERIALIZED \(SELECT id AS post_id FROM posts WHERE group_id IS NULL AND nyaitter_search_spaced.*LIKE \$1 AND nyaitter_search_spaced.*LIKE \$2\)/s);
  for(const candidate of [first.indexed.jp,first.indexed.spaced]){
    assert.match(candidate.sql,/CROSS JOIN LATERAL/);
    assert.match(candidate.sql,/parent_post.id = posts.reply_to/);
    assert.equal((candidate.sql.match(/position\(/g)||[]).length,4);
    assert.match(candidate.sql,/ORDER BY matched.created_at DESC, matched.id DESC LIMIT \$\d+$/);
  }
  const cursor=encodePostCursor({id:123,created_at:'2026-01-01T00:00:00Z'});
  await db.searchPostIds('猫 犬',30,0,null,1,{searchFilters:filters,cursor});
  assert.match(captured[1].indexed.jp.sql,/\(created_at, id\) < \(\$4, \$5\)/);
  assert.equal(captured[1].indexed.jp.values[4],123);
  await db.searchPostIds('猫 犬',30,12,null,1,{searchFilters:filters});
  assert.match(captured[2].indexed.spaced.sql,/OFFSET \$\d+$/);
  await db.searchPostIds('猫 犬',30,0,77,1,{searchFilters:filters});
  assert.match(captured[3].indexed.jp.sql,/id < \$4/);
});
test('two-short conjunction only: OR, negation, nonshort terms and operator filters keep the old runner', async () => {
  const db=new PostgresAdapter({});
  let path=[];
  db._runShortConjunctionSearch=async ordered=>{path.push('short');return[]};
  db._runAdvancedSearchQuery=async()=>{path.push('other');return[]};
  for(const q of ['猫 犬','!? ??','aa bb','猫 OR 犬','猫 -犬','猫 has:media','猫 技術開発']){
    await db.searchPostIds(q,30,0,null,1,{searchFilters:parsePostSearchQuery(q)});
  }
  assert.deepEqual(path,['short','short','short','other','other','other','other']);
});
test('short conjunction plans use maximum two simultaneous variants and alternate after timeout', async () => {
  const db=new PostgresAdapter({});
  const seen=[];
  db._raceSearchPlans=async(specs, delay, deadline)=>{
    seen.push(specs);
    assert.ok(deadline>Date.now() && deadline-Date.now()<=750);
    assert.equal(specs.filter(s=>!s.afterFailure).length,2);
    const indexed=specs.find(s=>s.mode==='short-jp');
    const spaced=specs.find(s=>s.mode==='short-spaced');
    assert.ok(indexed.requireJpBitmap);
    assert.ok(spaced.requireSpacedBitmap);
    return {mode:'short-spaced',rows:[{id:7,created_at:'2026-01-01T00:00:00Z'}]};
  };
  const words='猫 犬',filters=parsePostSearchQuery(words);
  assert.deepEqual((await db.searchPostIds(words,30,0,null,1,{searchFilters:filters})).ids,[7]);
  assert.equal(seen[0][2].afterFailure,'short-jp');
  assert.deepEqual((await db.searchPostIds(words,30,0,null,1,{searchFilters:filters})).ids,[7]);
  assert.equal(seen[1][2].afterFailure,'short-spaced','warm successful index is preferred');
  await db.searchPostIds('あい うえ',30,0,null,1,{searchFilters:parsePostSearchQuery('あい うえ')});
  assert.equal(seen[2][2].afterFailure,'short-spaced','adjacency-sensitive terms start with spaced index');
});
test('short conjunction deadline never restarts the same failed ordered statement', async ()=>{
  const db=new PostgresAdapter({});
  let attempts=0;
  db._raceSearchPlans=async()=>{attempts++;throw Object.assign(new Error('all search plans failed'),{failures:[{mode:'short-ordered',error:{code:'57014'}},{mode:'short-jp',error:{code:'57014'}},{mode:'short-spaced',error:{code:'57014'}}]})};
  db._runAdvancedSearchQueryFallback=async()=>assert.fail('do not restart an exhausted interactive search');
  await assert.rejects(db.searchPostIds('猫 犬',30,0,null,1,{searchFilters:parsePostSearchQuery('猫 犬')}),e=>e.statusCode===503);
  assert.equal(attempts,1);assert.equal(db._searchActiveSlots,0);
});

test('short conjunction uses the route shared deadline and never resets an expired window', async () => {
  const db=new PostgresAdapter({});
  const filters=parsePostSearchQuery('猫 犬');
  assert.equal(db.supportsShortConjunctionSearch(filters),true);
  assert.equal(db.supportsShortConjunctionSearch(parsePostSearchQuery('猫 OR 犬')),false);
  assert.equal(db.supportsShortConjunctionSearch(parsePostSearchQuery('猫 has:media')),false);
  assert.equal(db.supportsShortConjunctionSearch(null),false);
  let calls=0;
  const startedAt=Date.now()-300;
  db._runShortConjunctionSearch=async (ordered,key,deadline)=>{
    calls++;
    assert.equal(deadline,startedAt+750);
    return [];
  };
  await db.searchPostIds('猫 犬',30,0,null,1,{searchFilters:filters,searchStartedAt:startedAt});
  await assert.rejects(db.searchPostIds('猫 犬',30,0,null,1,{searchFilters:filters,searchStartedAt:Date.now()-1000}), e=>e.statusCode===503);
  assert.equal(calls,1);
  assert.equal(db._searchActiveSlots,0);
});
