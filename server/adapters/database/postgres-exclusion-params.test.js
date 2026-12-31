'use strict';

// タイムライン・おすすめの除外作者IDが、組み合わせごとのリテラル連結ではなく
// 配列パラメータ（user_id <> ALL($n::int[])）として渡されることの回帰テスト。
// 同じ SQL 文字列を使ってプランキャッシュを再利用できることも確かめる。
const assert = require('node:assert/strict');
const { test } = require('node:test');
const PostgresAdapter = require('./postgres/PostgresAdapter');

function recordingAdapter() {
  const adapter = Object.create(PostgresAdapter.prototype);
  const calls = [];
  adapter.pool = {
    async query(sql, params) {
      calls.push({ sql: String(sql), params });
      return { rows: [] };
    },
  };
  adapter._applyPostBodyArchive = async () => {};
  return { adapter, calls };
}

function paramAt(sql, params, name) {
  const match = new RegExp(`\\$(\\d+)::int\\[\\]`).exec(sql);
  assert.ok(match, `placeholder for ${name} in SQL: ${sql.slice(0, 120)}`);
  return params[Number(match[1]) - 1];
}

test('タイムラインの除外作者IDは配列パラメータで渡され、SQL文字列が除外集合に依らない', async () => {
  const { adapter, calls } = recordingAdapter();
  adapter._getTimelineExcludedAuthorIds = async () => new Set([5, 6]);
  const result = await adapter.getTimelinePostIds({ tab: 'announce', viewerId: 1, limit: 10 });
  assert.deepEqual(result.ids, []);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].sql.includes('user_id <> ALL('));
  assert.ok(!calls[0].sql.includes('NOT IN (5,6)'));
  assert.deepEqual(paramAt(calls[0].sql, calls[0].params, 'timeline'), [5, 6]);
  const firstSql = calls[0].sql;

  // 除外集合が変わっても、プレースホルダ番号は同じなので SQL は完全に一致する。
  calls.length = 0;
  adapter._getTimelineExcludedAuthorIds = async () => new Set([7, 8, 9, 10]);
  await adapter.getTimelinePostIds({ tab: 'announce', viewerId: 1, limit: 10 });
  assert.equal(calls[0].sql, firstSql, '除外集合が変わっても同じ SQL 文字列');
  assert.deepEqual(paramAt(calls[0].sql, calls[0].params, 'timeline2'), [7, 8, 9, 10]);
  assert.deepEqual(calls[0].params.slice(0, -1), [0]);

  // カーソル付き（位置指定あり）でも番号が正しく付く。
  calls.length = 0;
  await adapter.getTimelinePostIds({ tab: 'announce', viewerId: 1, limit: 10, cursorCreatedAt: '2026-12-01T00:00:00.000Z', cursorId: 99 });
  assert.equal(calls.length, 1);
  assert.deepEqual(paramAt(calls[0].sql, calls[0].params, 'timeline cursor'), [7, 8, 9, 10]);
  assert.deepEqual(calls[0].params.slice(0, -1), ['2026-12-01T00:00:00.000Z', 99]);

  // announce タブ（先頭に viewerId が無い値配列）でも番号が正しい。
  calls.length = 0;
  await adapter.getTimelinePostIds({ tab: 'announce', viewerId: 1, limit: 10 });
  assert.equal(calls.length, 1);
  assert.ok(calls[0].sql.includes('announcement = TRUE'));
  assert.deepEqual(paramAt(calls[0].sql, calls[0].params, 'announce'), [7, 8, 9, 10]);

  // 除外が無いときはプレースホルダ自体を出さない。
  calls.length = 0;
  adapter._getTimelineExcludedAuthorIds = async () => new Set();
  await adapter.getTimelinePostIds({ tab: 'announce', viewerId: 1, limit: 10 });
  assert.ok(!calls[0].sql.includes('<> ALL('));
  assert.deepEqual(calls[0].params, [0]);
});

async function seedViewerCaches(adapter, { blocks }) {
  const expiresAt = Date.now() + 60000;
  const Cache = require('../../utils/RefreshAheadCache');
  adapter._affinityCache = new Cache({freshMs:60000,staleMs:60000});
  adapter._genreAffinityCache = new Cache({freshMs:60000,staleMs:60000});
  await adapter._affinityCache.get(1,()=>({rows:[{keyword:'猫',score:1,updated_at:new Date()}]}));
  await adapter._genreAffinityCache.get(1,()=>({rows:[]}));
  adapter._followCache = new Map([[1, { follows: new Set(), expiresAt }]]);
  adapter._reactionCache = new Map([[1, { posts: new Set(), expiresAt }]]);
  adapter._feedbackCache = new Map([[1, {
    postIds: new Set(), authorIds: new Set(), authorCounts: new Map(), tagCounts: new Map(), expiresAt,
  }]]);
  adapter._blockCache = new Map([[1, { blocks: new Set(blocks), expiresAt }]]);
  adapter._muteCache = new Map([[1, { mutes: new Set(), expiresAt }]]);
}

test('おすすめの除外作者IDは候補・親和性チャネルの両方で配列パラメータになり、SQLが除外集合に依らない', async () => {
  const { adapter, calls } = recordingAdapter();
  await seedViewerCaches(adapter, { blocks: [5, 6] });
  await adapter.getRecommendedPostIds({ viewerId: 1, limit: 10 });
  const exclusionCalls = calls.filter((call) => call.sql.includes('<> ALL('));
  assert.ok(exclusionCalls.length >= 2, `候補と親和性チャネルの両方で除外する (${exclusionCalls.length})`);
  for (const call of exclusionCalls) {
    assert.deepEqual(paramAt(call.sql, call.params, 'recommendation'), [5, 6]);
  }
  assert.ok(!calls.some((call) => call.sql.includes('NOT IN (5,6)')));
  const candidateCall = exclusionCalls.find((call) => call.sql.includes('p.reply_to IS NULL AND p.user_id != $1'));
  assert.ok(candidateCall, '候補クエリに除外が入る');
  assert.ok(calls.some((call) => call.sql.includes('p.tags ?| $2::text[]') && call.sql.includes('<> ALL(')), '親和性チャネルにも除外パラメータが入る');
  const candidateSql = candidateCall.sql;
  const channelSql = exclusionCalls.find((call) => call !== candidateCall && call.sql.includes('90 days')).sql;

  // 除外集合が変わっても SQL 文字列は同一（プランキャッシュを再利用できる）。
  calls.length = 0;
  adapter._candidatePostsCache = { posts: [], hasMore: false, expiresAt: 0 };
  adapter._channelRowsCache = new Map();
  await seedViewerCaches(adapter, { blocks: [7, 8, 9, 10, 11] });
  await adapter.getRecommendedPostIds({ viewerId: 1, limit: 10 });
  const secondExclusionCalls = calls.filter((call) => call.sql.includes('<> ALL('));
  const secondCandidate = secondExclusionCalls.find((call) => call.sql.includes('p.reply_to IS NULL AND p.user_id != $1'));
  const secondChannel = secondExclusionCalls.find((call) => call !== secondCandidate && call.sql.includes('90 days'));
  assert.equal(secondCandidate.sql, candidateSql);
  assert.equal(secondChannel.sql, channelSql);
  assert.deepEqual(paramAt(secondCandidate.sql, secondCandidate.params, 'candidate2'), [7, 8, 9, 10, 11]);
  assert.deepEqual(paramAt(secondChannel.sql, secondChannel.params, 'channel2'), [7, 8, 9, 10, 11]);
});

test('おすすめの日時カーソルは複合索引の範囲で取得する', async () => {
  const createdAt = '2026-12-01T00:00:00.000Z';
  for (const viewerId of [null, 1]) {
    const { adapter, calls } = recordingAdapter();
    if (viewerId) await seedViewerCaches(adapter, { blocks: [5, 6] });
    await adapter.getRecommendedPostIds({ viewerId, limit: 10, cursorCreatedAt: createdAt, cursorId: 99 });
    const cursorCall = calls.find(call => call.sql.includes('ORDER BY p.created_at DESC, p.id DESC'));
    assert.ok(cursorCall);
    const [first, second] = viewerId ? [2, 3] : [1, 2];
    assert.ok(cursorCall.sql.includes(`(p.created_at, p.id) < ($${first}, $${second})`));
    assert.deepEqual(cursorCall.params.slice(first - 1, second), [createdAt, 99]);
  }
});

test('人気候補の更新中は同時のおすすめ取得を待たせず集計を重複しない', async () => {
  const { adapter } = recordingAdapter();
  const previous = { id: 10, user_id: 3, created_at: new Date(), tags: [], genres: [] };
  adapter._popularPostsCache = { posts: [previous], expiresAt: Date.now() - 10 };
  let aggregateCalls = 0;
  const { promise, resolve } = Promise.withResolvers();
  adapter.pool.query = async (sql) => {
    if (sql.includes("INTERVAL '7 days'")) {
      aggregateCalls++;
      return promise;
    }
    return { rows: [] };
  };
  let first, second;
  try {
    first = await adapter.getRecommendedPostIds({ limit: 5 });
    const pending = adapter.getRecommendedPostIds({ limit: 5 });
    let finished = false;
    pending.then(() => { finished = true; });
    await new Promise(setImmediate);
    assert.equal(aggregateCalls, 1);
    assert.equal(finished, true);
    second = await pending;
    assert.deepEqual(first.ids, second.ids);
  } finally {
    resolve({ rows: [] });
  }
});

test('人気候補が空でも有効期限内に再集計しない', async () => {
  const { adapter, calls } = recordingAdapter();
  await adapter.getRecommendedPostIds({ limit: 5 });
  await adapter.getRecommendedPostIds({ limit: 5 });
  assert.equal(calls.filter(call => call.sql.includes("INTERVAL '7 days'")).length, 1);
});

function channelFixture() {
  const {adapter} = recordingAdapter();
  const expiresAt = Infinity;
  for (const [cache, value] of [
    ['_followCache', {follows:new Set([9])}], ['_reactionCache',{posts:new Set()}],
    ['_feedbackCache',{postIds:new Set(),authorIds:new Set()}], ['_blockCache',{blocks:new Set()}], ['_muteCache',{mutes:new Set()}],
  ]) adapter[cache] = new Map([1,2].map(id=>[id,{...value,expiresAt}]));
  let tags = ['artist'];
  adapter._getTopAffinityRows = async (_,kind) => ({rows:kind==='keyword'?tags.map(keyword=>({keyword,score:1})):[]});
  const calls = { follow:[], affinity:[], main:[] };
  adapter.pool.query = async (sql,params) => {
    const channel = sql.includes("INTERVAL '30 days'") && sql.includes('p.user_id = ANY') && sql.includes('LIMIT $2') ? 'follow'
      : sql.includes("INTERVAL '90 days'") && sql.includes('p.tags ?|') ? 'affinity' : null;
    if (channel) {
      return new Promise((resolve,reject)=>calls[channel].push({resolve,reject,params}));
    }
    if (sql.includes('p.reply_to IS NULL AND p.user_id != $1') && sql.includes('LIMIT')) calls.main.push(params);
    return {rows:[]};
  };
  return {adapter,calls,setTags(next){tags=next}, run:(viewerId=1,present=[])=>adapter.getRecommendedPostIds({
    viewerId,limit:5,recommendationHead:require('../../utils/recommendationHead').readRecommendationHead({limit:5,present_ids:present}),
  })};
}
const tick = () => new Promise(setImmediate);
const post = id => ({id,user_id:9,created_at:new Date(),tags:[],genres:[],repost_to:null,repost_count:0});

test('concurrent identical supplements share SQL, not returned heads; a caller can stop waiting', async () => {
  const {calls,run}=channelFixture();
  const a=run(1,[123]), b=run(1,[124]), c=run(1,[125]);
  const abort=new AbortController();
  const abandoned=Promise.race([c,new Promise((_,reject)=>abort.signal.addEventListener('abort',()=>reject(new Error('cancelled')),{once:true}))]);
  abort.abort();
  await assert.rejects(abandoned,/cancelled/);
  await tick();
  assert.deepEqual([calls.follow.length,calls.affinity.length,calls.main.length],[1,1,3]);
  calls.follow[0].resolve({rows:[post(123)]});calls.affinity[0].resolve({rows:[]});
  const [left,right,completed]=await Promise.all([a,b,c]);
  assert.deepEqual(left.ids,[]);assert.deepEqual(right.ids,[123]);assert.deepEqual(completed.ids,[123]);
  assert.notEqual(right.ids,completed.ids);
});

test('a different viewer, exact keyword boundaries and a changed exclusion cannot join an existing load', async () => {
  const {adapter,calls,run,setTags}=channelFixture();
  setTags(['a,b']);const first=run();await tick();
  setTags(['a','b']);const second=run();await tick();
  const other=run(2);await tick();
  adapter._blockCache.set(1,{blocks:new Set([85]),expiresAt:Infinity}); const newest=run();await tick();
  assert.deepEqual([calls.follow.length,calls.affinity.length],[4,4]);
  for (const i of [3,2,1,0]) {
    calls.follow[i].resolve({rows:[post(21+i)]});calls.affinity[i].resolve({rows:[]});
    await [first,second,other,newest][i];
  }
  assert.deepEqual((await run()).ids,[24]);
  assert.deepEqual((await run(2)).ids,[23]);
  assert.deepEqual([calls.follow.length,calls.affinity.length],[4,4]);
});

test('failed supplement is not cached; invalidation while a load is in progress prevents stale writeback', async () => {
  const {adapter,calls,run}=channelFixture();
  const a=run(), b=run();await tick();
  calls.follow[0].reject(new Error('test'));calls.affinity[0].resolve({rows:[]});
  assert.deepEqual((await Promise.all([a,b])).map(r=>r.ids),[[],[]]);
  const inflight=run();await tick();
  adapter._channelRowsCache.clear();
  const fresh=run();await tick();
  calls.follow[2].resolve({rows:[post(305)]}); calls.affinity[2].resolve({rows:[]});
  await fresh;
  calls.follow[1].resolve({rows:[post(304)]}); calls.affinity[1].resolve({rows:[]});
  assert.deepEqual((await inflight).ids,[304]);
  assert.deepEqual((await run()).ids,[305]);
  assert.deepEqual([calls.follow.length,calls.affinity.length],[3,3]);
});

test('stale supplements return immediately while one refresh runs for the same viewer and scope', async () => {
  const {adapter,calls,run}=channelFixture();
  const first=run();await tick();calls.follow[0].resolve({rows:[post(503)]});calls.affinity[0].resolve({rows:[]});await first;
  adapter._channelRowsCache.get(1).expiresAt=Date.now()-100;
  const [a,b]=await Promise.all([run(),run()]);
  assert.deepEqual([a.ids,b.ids],[[503],[503]]);
  assert.deepEqual([calls.follow.length,calls.affinity.length],[2,2]);
  calls.follow[1].resolve({rows:[post(504)]});calls.affinity[1].resolve({rows:[]});await tick();
  assert.deepEqual((await run()).ids,[504]);
});
