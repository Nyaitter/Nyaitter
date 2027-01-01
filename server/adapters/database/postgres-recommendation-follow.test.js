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


test('空の共有を確認済みの通常投稿だけは共有を再走査せず、到達数は毎回読み取る', async () => {
  const rows=[{id:1,public:true,actors:[],impression_view_count:4}];
  const {adapter,calls}=recordingAdapter(rows);
  const post={id:1,user_id:2,repost_count:0,repost_to:null};
  const read=async input=>(await adapter.getRecommendationValueEvidence([input])).get(1);
  assert.equal((await read(post)).reach,4);
  assert.match(calls.at(-1).sql,/FROM posts r WHERE r.repost_to=c.id/);
  rows[0].impression_view_count=6;
  assert.equal((await read(post)).reach,6);
  assert.match(calls.at(-1).sql,/cached_empty_public_reposts/);
  await read({...post,repost_to:3});
  assert.doesNotMatch(calls.at(-1).sql,/cached_empty_public_reposts/);
  const {repost_to,...unknown}=post;
  await read(unknown);
  assert.doesNotMatch(calls.at(-1).sql,/cached_empty_public_reposts/);
  adapter._invalidateRepostEvidence(post.id);
  await read(post);
  assert.doesNotMatch(calls.at(-1).sql,/cached_empty_public_reposts/);
});

test('recommendation exposure uses one nonblocking author aggregate and caches missing values as zero', { timeout: 5000 }, async t => {
  const config = require('../../config');
  const prior = config.recommendationQualitySignals;
  config.recommendationQualitySignals = false;
  t.after(() => { config.recommendationQualitySignals = prior; });
  const db = new PostgresAdapter({});
  const candidates = [101, 102, 103].map((id, index) => ({
    id, user_id: index === 2 ? 12 : 11, created_at: new Date(), tags: [], genres: [],
    repost_to: null, like_count: 0, star_count: 0, repost_count: 0, reply_count: 0, recommendation_penalty: 0,
  }));
  t.mock.method(db, '_flushPendingAffinityForUser', async () => {});
  t.mock.method(db, '_getTopAffinityRows', async () => ({ rows: [] }));
  t.mock.method(db, '_getAllFollowIdRows', async () => [2, 3, 4, 5, 6].map(following_id => ({ following_id })));
  t.mock.method(db, 'getPostFeedbackForUser', async () => ({ postIds: [], authorIds: [] }));
  t.mock.method(db, 'getUserById', async () => ({ block: [] }));
  t.mock.method(db, 'getMuteIds', async () => []);
  t.mock.method(db, '_likeTotalsReady', async () => true);
  t.mock.method(db, 'getViewedPostIds', async () => new Set());
  t.mock.method(db, 'getRecommendationValueEvidence', async () => new Map());
  let finishExposure;
  const pendingExposure = new Promise(resolve => { finishExposure = resolve; });
  let exposureCalls = 0;
  db.pool = {
    async query(sql, params) {
      if (sql.includes('SUM(impression_view_count)') && sql.includes('post_impression_metrics')) {
        exposureCalls += 1;
        assert.match(sql, /WHERE user_id = ANY\(\$1::int\[\]\) AND created_at > NOW\(\) - INTERVAL '30 days'/);
        assert.match(sql, /GROUP BY user_id/);
        assert.deepEqual(params, [[11, 12]]);
        return pendingExposure;
      }
      if (sql.includes('FROM posts p') && sql.includes('LEFT JOIN users u')) return { rows: candidates };
      return { rows: [] };
    },
  };
  const params = { viewerId: 1, limit: 15 };
  try {
    const cold = await db.getRecommendedPostIds(params);
    assert.equal(exposureCalls, 1);
    assert.deepEqual(cold.ids.slice().sort((a,b) => a-b), [101, 102, 103]);
    assert.equal(db._authorExposureCache.get(11).refreshing, true);
    assert.equal(db._authorExposureCache.get(12).refreshing, true);
    await db.getRecommendedPostIds(params);
    assert.equal(exposureCalls, 1, '同じ著者の更新を重複させない');
    finishExposure({ rows: [{ user_id: 11, views: 42 }] });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(db._authorExposureCache.get(11).views, 42);
    assert.equal(db._authorExposureCache.get(12).views, 0);
    assert.equal(db._authorExposureCache.get(12).refreshing, undefined);
    await db.getRecommendedPostIds(params);
    assert.equal(exposureCalls, 1);
  } finally {
    finishExposure({ rows: [] });
  }
});

test('low-exposure boost uses actual Neutral profile and persisted views even on a head refresh', async t => {
  const config = require('../../config');
  const before = config.recommendationQualitySignals;
  config.recommendationQualitySignals = true;
  t.after(()=>{config.recommendationQualitySignals=before});
  const db = new PostgresAdapter({});
  const now = new Date();
  const candidates = [101,102,103].map((id,index)=>({
    id,user_id:11+index,created_at:now,tags:['猫'],genres:[],repost_to:null,
    like_count:0,star_count:0,repost_count:0,reply_count:0,recommendation_penalty:0
  }));
  t.mock.method(db,'_flushPendingAffinityForUser',async()=>{});
  t.mock.method(db,'_getTopAffinityRows',async(_,kind)=>({rows:kind==='keyword'?[{keyword:'猫',score:20,updated_at:now}]:[]}));
  t.mock.method(db,'_getAllFollowIdRows',async()=>[]);
  t.mock.method(db,'getPostFeedbackForUser',async()=>({postIds:[],authorIds:[]}));
  t.mock.method(db,'getUserById',async()=>({block:[]}));
  t.mock.method(db,'getMuteIds',async()=>[]);
  t.mock.method(db,'_likeTotalsReady',async()=>true);
  t.mock.method(db,'getRecommendationValueEvidence',async()=>new Map());
  t.mock.method(db,'getReputationProfiles',async()=>({12:{v2:true,trust:{rank:'Credible',score:220}}}));
  let seen = new Set();
  t.mock.method(db,'getViewedPostIds',async()=>seen);
  let release;
  const hold=new Promise(r=>{release=r;});
  db.pool={async query(sql){
    if(sql.includes('SUM(impression_view_count)'))return hold;
    if(sql.includes('FROM posts p')&&sql.includes('LEFT JOIN users u'))return {rows:candidates};
    return {rows:[]};
  }};
  const params={viewerId:1,limit:15,recommendationHead:{presentIds:new Set(),seenFactors:new Map()}};
  const cold=await db.getRecommendedPostIds(params);
  assert.equal(cold.ids[0],103); // no unmeasured author receives the bonus
  const refreshing=db._authorExposureRefresh;
  release({rows:[{user_id:13,views:200}]});await refreshing;
  assert.equal((await db.getRecommendedPostIds(params)).ids[0],101);
  seen=new Set([101]);
  assert.equal((await db.getRecommendedPostIds(params)).ids[0],103);
});
