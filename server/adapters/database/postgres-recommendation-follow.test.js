'use strict';

// フォロー集合の取得がページごとの OFFSET ループではなく、上限付きの1問い合わせであること。
const assert = require('node:assert/strict');
const { test } = require('node:test');
const PostgresAdapter = require('./postgres/PostgresAdapter');
const { decodePostCursor } = require('../../utils/postCursor');
const { readRecommendationHead } = require('../../utils/recommendationHead');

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

function windowFixture(load) {
  const { adapter } = recordingAdapter();
  adapter._likeTotalsReady = async () => true;
  adapter.getRecommendationValueEvidence = async () => new Map();
  adapter.getUserById = async () => ({ block: [] });
  adapter.getMuteIds = async () => [];
  adapter.getPostFeedbackForUser = async () => ({});
  const windows = [];
  adapter.pool.query = async (sql, params) => {
    if (!sql.includes('LEFT JOIN users u ON u.id = p.user_id') && !sql.startsWith('WITH page AS MATERIALIZED')) return { rows: [] };
    windows.push(params);
    return { rows: await load(params) };
  };
  return { windows, page: options => adapter.getRecommendedPostIds(options) };
}

test('ゲストの先頭窓は要求ごとに番兵と再開位置を決め、足りない窓だけ引き直す', async () => {
  const created_at = new Date();
  const rows = Array.from({length: 400}, (_, i) => ({
    id: 400 - i, user_id: 500 - i, created_at, like_count: i === 300 ? 100 : 0,
  }));
  const { windows, page } = windowFixture(([limit]) => rows.slice(0, limit));
  const small = await page({limit: 5});
  assert.equal(small.next_offset, 240);
  assert.equal(small.has_more, true);
  assert.equal(decodePostCursor(small.next_cursor).id, 161);
  assert.ok(!small.ids.includes(100));
  const large = await page({limit: 60});
  assert.equal(large.next_offset, 400);
  assert.equal(large.has_more, false);
  assert.equal(large.next_cursor, null);
  assert.equal(large.ids[0], 100);
  assert.deepEqual(await page({limit: 5}), small);
  assert.equal((await page({limit: 100})).next_offset, 400);
  assert.deepEqual(windows, [[241, 0], [481, 0]]);
});

test('ゲストの同時取得では採点と閲覧記録を共有せず、別の範囲や閲覧者は独立して読む', async () => {
  const created_at = new Date();
  const rows = [9, 8].map(id => ({id, user_id: id, created_at}));
  const { windows, page } = windowFixture(() => rows);
  const [first, second] = await Promise.all([
    page({limit: 100}),
    page({limit: 1, recommendationHead: readRecommendationHead({seen: [{id: 9, age_seconds: 0}]})}),
  ]);
  assert.deepEqual(first.ids, [9, 8]);
  assert.deepEqual(second.ids, [8]);
  assert.deepEqual(windows, [[801, 0]]);
  await page({recommendationHead: readRecommendationHead({present_ids: [9]})});
  await page({offset: 500000});
  await page({beforeId: 8});
  await page({cursorCreatedAt: created_at, cursorId: 9});
  await page({viewerId: 1});
  assert.deepEqual(windows.slice(1), [[241, 0, [9]], [241, 500000], [8, 241], [created_at, 9, 241], [1, 241, 0]]);
});

test('先頭窓の失敗後は再取得でき、遅れた小さい窓は新しい結果を上書きしない', async () => {
  const pending = Promise.withResolvers();
  const { windows, page } = windowFixture(([limit]) => {
    if (windows.length === 1) throw new Error('fixture');
    if (limit === 241) return pending.promise;
    return [{id: 12, user_id: 3, created_at: new Date()}];
  });
  await assert.rejects(page({limit: 5}), /fixture/);
  const first = page({limit: 5});
  await page({limit: 100});
  pending.resolve([{id: 11, user_id: 3, created_at: new Date()}]);
  assert.deepEqual((await first).ids, [11]);
  assert.deepEqual((await page({limit: 5})).ids, [12]);
  assert.equal(windows.length, 3);
});

test('拡張フォローは有効な2万件までは配列、それを超えると全フォローから判定する', async () => {
  for (const count of [20000, 20001]) {
    const { adapter, calls } = recordingAdapter();
    adapter._getAllFollowIdRows = async () => [0, ...Array.from({length: count}, (_, i) => i + 10)]
      .map(following_id => ({following_id: String(following_id)}));
    adapter.getUserById = async () => ({block: []});
    adapter.getMuteIds = async () => [];
    adapter.getPostFeedbackForUser = async () => ({});
    const profile = await adapter.getUserRecommendationProfile(1, {extendedCandidateIds: [3]});
    assert.equal(profile.follows.at(-1), count + 9);
    const query = calls.find(call => call.sql.includes('f2.following_id'));
    assert.deepEqual(query.params[1], [3]);
    if (count === 20000) assert.deepEqual(query.params[0], profile.follows.slice(1));
    else {
      assert.equal(query.params[0], 1);
      assert.match(query.sql, /JOIN follows f1/);
    }
  }
});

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
  t.mock.method(db,'getViewerPostReactions',async ids=>ids.map(post_id=>({post_id, liked_by_me:false, starred_by_me:false, reposted_by_me:false})));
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
