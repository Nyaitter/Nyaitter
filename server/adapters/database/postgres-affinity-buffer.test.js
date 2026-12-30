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

test('親和性取得を同一利用者・種類で共通化し、書込み後は新しい値を取る', async () => {
 let score=2;
 const {adapter,queries}=recordingAdapter((sql,params)=>{
   if(sql.startsWith('SELECT keyword, score'))return {rows:[{keyword:'cat',score:String(params[0]===7?score:9),updated_at:new Date(0)}]};
   if(sql.includes('INSERT INTO user_keyword_affinities'))score+=2;
   return {rows:[],rowCount:1};
 });
 const results=await Promise.all(Array.from({length:12},()=>adapter._getTopAffinityRows(7,'keyword')));
 assert.ok(results.every(r=>r.rows[0].score==='2'));
 assert.equal(queries.filter(c=>c.sql.startsWith('SELECT keyword, score')).length,1);
 assert.equal((await adapter._getTopAffinityRows(8,'keyword')).rows[0].score,'9');
 adapter.queueUserKeywordAffinityDelta(7,['cat'],2);
 await Promise.all([adapter.flushPendingAffinityWrites(),adapter.flushPendingAffinityWrites()]);
 assert.equal((await adapter._getTopAffinityRows(7,'keyword')).rows[0].score,'4');
 assert.equal((await adapter._getTopAffinityRows(8,'keyword')).rows[0].score,'9');
 assert.equal(queries.filter(c=>c.sql.startsWith('SELECT keyword, score')&&c.params[0]===7).length,2);
 assert.equal(queries.filter(c=>c.sql.startsWith('SELECT keyword, score')&&c.params[0]===8).length,1);
 assert.equal(queries.filter(c=>c.sql.includes('INSERT INTO user_keyword_affinities')).length,1);
});

test('親和性取得失敗をキャッシュせず、次の要求で再取得する', async () => {
 let attempts=0;
 const {adapter}=recordingAdapter(sql=>{
   if(sql.startsWith('SELECT keyword, score')){
     if(++attempts===1)throw Error('unavailable');
     return {rows:[{keyword:'cat',score:'2',updated_at:new Date(0)}]};
   }
 });
 await assert.rejects(adapter._getTopAffinityRows(7,'keyword'),/unavailable/);
 assert.equal((await adapter._getTopAffinityRows(7,'keyword')).rows[0].score,'2');
 assert.equal(attempts,2);
});

test('ユーザー推薦は無関係の親和性書込みを待たず、本人のキーワードを反映する', async () => {
  let releaseWrite;
  let beginWrite;
  const blocked = new Promise(resolve => { releaseWrite = resolve; });
  const started = new Promise(resolve => { beginWrite = resolve; });
  const { adapter, queries } = recordingAdapter((sql) => {
    if (sql.includes('INSERT INTO user_keyword_affinities')) {
      beginWrite();
      return blocked.then(() => ({rows:[], rowCount:1}));
    }
    return {rows:[],rowCount:0};
  });
  adapter.queueUserKeywordAffinityDelta(9, ['cat'], 1);
  const flushing = adapter.flushPendingAffinityWrites();
  await started;
  try {
    const unrelated = adapter.getUserRecommendationProfile(7, {
      extendedCandidateIds: [], includeGenreAffinities: false,
    });
    const viewer = adapter.getUserRecommendationProfile(9, {
      extendedCandidateIds: [], includeGenreAffinities: false,
    });
    let unrelatedDone = false;
    let viewerDone = false;
    unrelated.then(() => { unrelatedDone = true; });
    viewer.then(() => { viewerDone = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(unrelatedDone, true);
    assert.equal(viewerDone, false);
    assert.ok(!queries.some(q => q.sql.includes('SELECT genre, score')));
    const profile = await unrelated;
    assert.deepEqual(profile.genreAffinities, []);
  } finally {
    releaseWrite();
    await flushing;
  }
});

test('本人のキーワード書込みが残るときは推薦の読み取りを後に行い、完全な取得はジャンルも読む', async () => {
  const {adapter, queries} = recordingAdapter(() => ({rows:[], rowCount:1}));
  adapter.queueUserKeywordAffinityDelta(7,['cat'],1);
  adapter.queueUserGenreAffinityDelta(7, [{id:'other'}],1);
  await adapter.getUserRecommendationProfile(7,{extendedCandidateIds:[],includeGenreAffinities:false});
  const write = queries.findIndex(q => q.sql.includes('INSERT INTO user_keyword_affinities'));
  const read = queries.findIndex(q => q.sql.includes('SELECT keyword, score'));
  assert.ok(write >= 0 && read > write);
  assert.ok(!queries.some(q=>q.sql.includes('SELECT genre, score')));
  await adapter.getUserRecommendationProfile(7,{extendedCandidateIds:[]});
  assert.ok(queries.some(q=>q.sql.includes('SELECT genre, score')));
});
