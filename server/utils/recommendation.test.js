'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { scoreRecommendedPosts, ageProximityScore, AGE_PROXIMITY_MAX } = require('./recommendation');

test('ageProximityScore: 同年齢で最大、差が開くほど減り、不明なら 0', () => {
  assert.equal(ageProximityScore(20, 20), AGE_PROXIMITY_MAX);
  const near = ageProximityScore(20, 23);
  const far = ageProximityScore(20, 40);
  assert.ok(near > far && far > 0, `near=${near} far=${far}`);
  assert.ok(Math.abs(ageProximityScore(20, 26) - AGE_PROXIMITY_MAX / Math.E) < 0.01);
  assert.equal(ageProximityScore(null, 20), 0);
  assert.equal(ageProximityScore(20, null), 0);
  assert.equal(ageProximityScore(undefined, undefined), 0);
});

function post(id, userId, extra = {}) {
  return { id, userId, createdAt: new Date('2026-01-01T00:00:00Z'), tags: [], likeCount: 0, starCount: 0, repostCount: 0, replyCount: 0, ...extra };
}

test('scoreRecommendedPosts: 近い年齢の投稿者の投稿が上に来る', () => {
  const now = new Date('2026-01-01T01:00:00Z').getTime();
  const posts = [post(1, 2), post(2, 3)];
  const scored = scoreRecommendedPosts(posts, {
    viewerId: 1,
    viewerAgeEstimate: 20,
    authorAgeEstimates: new Map([[2, 21], [3, 45]]),
    now,
    limit: 10,
  });
  assert.equal(scored[0].authorId, 2);
  assert.ok(scored[0].score - scored[1].score > 5, `diff=${scored[0].score - scored[1].score}`);
});

test('scoreRecommendedPosts: 年齢が無ければボーナスなし（同条件は同点）', () => {
  const now = new Date('2026-01-01T01:00:00Z').getTime();
  const posts = [post(1, 2), post(2, 3)];
  const scored = scoreRecommendedPosts(posts, { viewerId: 1, now, limit: 10 });
  assert.equal(scored[0].score, scored[1].score);
});

test('scoreRecommendedPosts: 投稿に埋め込まれた年齢だけではボーナスは付かない', () => {
  const now = new Date('2026-01-01T01:00:00Z').getTime();
  // 年齢はゲート済みの authorAgeEstimates 経由でのみ使う。候補行の埋め込み値は
  // V2 無効時にも残りうるため、採点では参照しない。
  const posts = [post(1, 2, { author_age_estimate: 40 }), post(2, 3, { author_age_estimate: 19 })];
  const scored = scoreRecommendedPosts(posts, { viewerId: 1, viewerAgeEstimate: 20, now, limit: 10 });
  assert.equal(scored[0].score, scored[1].score);
});

test('dislikedAuthorCounts: 除外はされず、回数でペナルティが強まる', () => {
  const now = new Date('2026-01-01T01:00:00Z').getTime();
  const posts = [post(1, 2, { likeCount: 100 }), post(2, 3, { likeCount: 100 }), post(3, 4, { likeCount: 100 })];
  const base = scoreRecommendedPosts(posts, { viewerId: 1, now, limit: 10 });
  const scoreOf = (scored, authorId) => scored.find((s) => s.authorId === authorId).score;
  const once = scoreRecommendedPosts(posts, { viewerId: 1, now, limit: 10, dislikedAuthorCounts: new Map([[2, 1]]) });
  assert.equal(once.length, 3, '1回では除外されない');
  assert.ok(scoreOf(once, 2) < scoreOf(base, 2), '1回でスコアが下がる');
  const twice = scoreRecommendedPosts(posts, { viewerId: 1, now, limit: 10, dislikedAuthorCounts: new Map([[2, 2]]) });
  assert.equal(twice.length, 3, '2回でも除外されない');
  assert.ok(scoreOf(twice, 2) < scoreOf(once, 2), '2回でさらに下がる');
  const many = scoreRecommendedPosts(posts, { viewerId: 1, now, limit: 10, dislikedAuthorCounts: new Map([[2, 5], [3, 5]]) });
  assert.equal(many.length, 3, '繰り返しても除外されない');
  assert.ok(scoreOf(many, 2) < scoreOf(twice, 2), '繰り返すほど下がる');
});

test('dislikedPostIds: 投稿は残り、乗算で強く沈む', () => {
  const now = new Date('2026-01-01T01:00:00Z').getTime();
  const { DISLIKED_POST_SCORE_FACTOR } = require('./recommendation');
  const posts = [post(1, 2), post(2, 3)];
  const plain = scoreRecommendedPosts(posts, { viewerId: 1, now, limit: 10 });
  const disliked = scoreRecommendedPosts(posts, { viewerId: 1, now, limit: 10, dislikedPostIds: new Set([1]) });
  assert.equal(disliked.length, 2, '評価した投稿も一覧に残る');
  const ratio = disliked.find((s) => s.id === 1).score / plain.find((s) => s.id === 1).score;
  assert.ok(Math.abs(ratio - DISLIKED_POST_SCORE_FACTOR) < 1e-9, `ratio=${ratio}`);
  assert.equal(disliked[disliked.length - 1].id, 1, '評価した投稿が末尾に沈む');
});

test('negativeTagCounts: 1回から効き、回数で強まる', () => {
  const now = new Date('2026-01-01T01:00:00Z').getTime();
  const posts = [post(1, 2, { tags: ['炎上'] }), post(2, 3, { tags: ['日常'] })];
  const plain = scoreRecommendedPosts(posts, { viewerId: 1, now, limit: 10 });
  const one = scoreRecommendedPosts(posts, { viewerId: 1, now, limit: 10, negativeTagCounts: new Map([['炎上', 1]]) });
  assert.ok(one.find((s) => s.id === 1).score < plain.find((s) => s.id === 1).score, '1回で下がる');
  const many = scoreRecommendedPosts(posts, { viewerId: 1, now, limit: 10, negativeTagCounts: new Map([['炎上', 5]]) });
  assert.ok(many.find((s) => s.id === 1).score < one.find((s) => s.id === 1).score, '繰り返されるとさらに沈む');
});

test('reactedPostIds: 一律減点ではなく乗算で強く沈む', () => {
  const now = new Date('2026-01-01T01:00:00Z').getTime();
  const posts = [post(1, 2), post(2, 3)];
  const plain = scoreRecommendedPosts(posts, { viewerId: 1, now, limit: 10 });
  const reacted = scoreRecommendedPosts(posts, { viewerId: 1, now, limit: 10, reactedPostIds: new Set([1]) });
  const ratio = reacted.find((s) => s.id === 1).score / plain.find((s) => s.id === 1).score;
  assert.ok(Math.abs(ratio - 0.3) < 1e-9, `ratio=${ratio}`);
});

test('authorTrustScores: 信頼スコアが負の投稿者は割合に応じて沈む', () => {
  const now = new Date('2026-01-01T01:00:00Z').getTime();
  const posts = [post(1, 2), post(2, 3), post(3, 4)];
  const scored = scoreRecommendedPosts(posts, {
    viewerId: 1,
    now,
    limit: 10,
    authorTrustScores: new Map([[2, -50], [3, 0], [4, -25]]),
  });
  const byAuthor = new Map(scored.map((s) => [s.authorId, s.score]));
  const base = byAuthor.get(3);
  assert.ok(Math.abs(byAuthor.get(2) / base - 0.5) < 1e-9, `下限では半分（${byAuthor.get(2) / base}）`);
  assert.ok(Math.abs(byAuthor.get(4) / base - 0.75) < 1e-9, `-25 では 0.75 倍（${byAuthor.get(4) / base}）`);
  assert.deepEqual(scored.map((s) => s.authorId), [3, 4, 2]);
});

test('affinity: 複数タグ一致が単一一致より明確に高い（飽和緩和）', () => {
  const now = new Date('2026-01-01T01:00:00Z').getTime();
  const profile = new Map([['猫', 12], ['写真', 12]]);
  const posts = [post(1, 2, { tags: ['猫'] }), post(2, 3, { tags: ['猫', '写真'] }), post(3, 4, { tags: [] })];
  const scored = scoreRecommendedPosts(posts, { viewerId: 1, now, limit: 10, keywordProfile: profile });
  const one = scored.find((s) => s.id === 1).score;
  const two = scored.find((s) => s.id === 2).score;
  const none = scored.find((s) => s.id === 3).score;
  assert.ok(two - one > 8, `two-one=${two - one}`);
  assert.ok(one - none > 20, `one-none=${one - none}`);
});

test('NFKC: 全角タグと半角タグが一致する', () => {
  const now = new Date('2026-01-01T01:00:00Z').getTime();
  const profile = new Map([['ＡＩ', 12]]);
  const posts = [post(1, 2, { tags: ['AI'] }), post(2, 3, { tags: [] })];
  const scored = scoreRecommendedPosts(posts, { viewerId: 1, now, limit: 10, keywordProfile: profile });
  assert.ok(scored.find((s) => s.id === 1).score > scored.find((s) => s.id === 2).score);
});

test('IDF-lite: ありふれたタグの一致は、珍しいタグの一致より弱い', () => {
  const now = new Date('2026-01-01T01:00:00Z').getTime();
  const profile = new Map([['日常', 12], ['陶芸', 12]]);
  const posts = [];
  for (let i = 0; i < 10; i += 1) posts.push(post(100 + i, 50 + i, { tags: ['日常'] }));
  posts.push(post(1, 2, { tags: ['日常'] }));
  posts.push(post(2, 3, { tags: ['陶芸'] }));
  const scored = scoreRecommendedPosts(posts, { viewerId: 1, now, limit: 30, keywordProfile: profile });
  assert.ok(scored.find((s) => s.id === 2).score > scored.find((s) => s.id === 1).score);
});

test('発見枠: 圏外候補を入れても元の5位は残り、落ちるのは末尾', () => {
  const now = new Date('2026-01-01T01:00:00Z').getTime();
  const follows = new Set([10, 11, 12, 13, 14, 15]);
  const posts = [];
  for (let i = 0; i < 6; i += 1) {
    posts.push(post(100 + i, 10 + i, { likeCount: 50 - i * 5 }));
  }
  posts.push(post(200, 99, { likeCount: 1 }));
  const scored = scoreRecommendedPosts(posts, { viewerId: 1, now, limit: 6, directFollows: follows });
  const ids = scored.map((s) => s.id);
  assert.ok(ids.includes(104), `元の5位が消えている: order=${ids}`);
  assert.ok(!ids.includes(105), `末尾が落ちていない: order=${ids}`);
});

test('発見枠: 拡張フォローは発動条件にも「フォロー中」判定にも数えない', () => {
  const now = new Date('2026-01-01T01:00:00Z').getTime();
  // 直接フォロー4人 + 拡張フォロー多数では発動しない。
  const direct = new Set([10, 11, 12, 13]);
  const extended = new Set([20, 21, 22, 23, 24, 25]);
  const posts = [];
  for (let i = 0; i < 4; i += 1) posts.push(post(100 + i, 10 + i, { likeCount: 50 - i * 5 }));
  for (let i = 0; i < 6; i += 1) posts.push(post(200 + i, 20 + i, { likeCount: 40 - i }));
  posts.push(post(300, 99, { likeCount: 1 }));
  const scored = scoreRecommendedPosts(posts, { viewerId: 1, now, limit: 10, directFollows: direct, extendedFollows: extended });
  assert.notEqual(scored[4].authorId, 99, '直接フォローが5未満では発見枠は発動しない');

  // 上位が拡張フォローの著者で埋まる場合は、すでに未フォローの著者が
  // 上位にいるため、発見枠の強制挿入は起きず自然な順序のままになる。
  const direct2 = new Set([10, 11, 12, 13, 14, 15]);
  const posts2 = [];
  for (let i = 0; i < 5; i += 1) posts2.push(post(200 + i, 20 + i, { likeCount: 60 - i * 5 }));
  for (let i = 0; i < 6; i += 1) posts2.push(post(100 + i, 10 + i, { likeCount: 0, createdAt: new Date('2025-01-01T00:00:00Z') }));
  posts2.push(post(300, 99, { likeCount: 1 }));
  const scored2 = scoreRecommendedPosts(posts2, { viewerId: 1, now, limit: 6, directFollows: direct2, extendedFollows: extended });
  assert.deepEqual(scored2.map((s) => s.authorId), [20, 21, 22, 23, 24, 99], `order=${scored2.map((s) => s.authorId)}`);
});

test('発見枠: 上位がフォロー中著者だけなら非フォローの最良候補が5位に入る', () => {
  const now = new Date('2026-01-01T01:00:00Z').getTime();
  const follows = new Set([10, 11, 12, 13, 14, 15]);
  const posts = [];
  for (let i = 0; i < 6; i += 1) {
    posts.push(post(100 + i, 10 + i, { likeCount: 50 - i * 5 }));
  }
  posts.push(post(200, 99, { likeCount: 1 }));
  const scored = scoreRecommendedPosts(posts, { viewerId: 1, now, limit: 6, directFollows: follows });
  assert.equal(scored.length, 6);
  assert.equal(scored[4].authorId, 99, `order=${scored.map((s) => s.authorId)}`);
});

test('scoreRecommendedPosts: 見た投稿は割り引かれて下がる', () => {
  const now = new Date('2026-01-01T01:00:00Z').getTime();
  const posts = [post(1, 2), post(2, 3)];
  const plain = scoreRecommendedPosts(posts, { viewerId: 1, now, limit: 10 });
  assert.equal(plain[0].score, plain[1].score);
  const viewed = scoreRecommendedPosts(posts, {
    viewerId: 1, now, limit: 10, viewedPostIds: new Set([1]),
  });
  assert.equal(viewed[0].id, 2);
  assert.ok(viewed[1].score < viewed[0].score, `scores=${viewed.map((s) => s.score)}`);
  assert.equal(viewed[1].score, plain[1].score * 0.7);
});

test('unverified repost totals cannot inflate a post and author risk stays optional', () => {
	const { scoreRecommendedPosts, recommendationTrustScore } = require('./recommendation');
	const now = Date.now();
	const viral = { id: 2, userId: 2, createdAt: now, repostCount: 10000 };
	const balanced = { id: 1, userId: 1, createdAt: now, likeCount: 3, starCount: 2, replyCount: 2 };
	const ids = (posts, options) => scoreRecommendedPosts(posts, { now, ...options }).map(post => post.id);
	assert.deepEqual(ids([viral, balanced], {}), [1, 2]);

	const profile = { trust: { score: -12 }, risk: { score: 100 } };
	assert.equal(recommendationTrustScore(profile), -12);
	assert.equal(recommendationTrustScore(profile, true), -50);
	assert.equal(recommendationTrustScore({ trust: { score: 100 } }, true), 0);
	assert.equal(recommendationTrustScore({ trust: { score: -25 }, risk: { score: 20 } }, true), -25);
});

test('a recommendation refresh excludes present rows but decays viewport history without excluding seen posts', () => {
  const { readRecommendationHead } = require('./recommendationHead');
  const now = Date.parse('2026-01-01T01:00:00Z');
  const head = readRecommendationHead({
    present_ids: [1, 1], seen: [{id: 2, age_seconds: 21600}, {id: 2, age_seconds: 0},
      {id: 3, age_seconds: 21600}, {id: 4, age_seconds: 259200}],
  });
  const rows = [1,2,3,4,5].map(id => post(id, id + 100));
  const ranked = scoreRecommendedPosts(rows, { viewerId: 9, recommendationHead: head, now });
  assert.deepEqual(ranked.map(row => row.id), [5,4,3,2]);
  // This is a hint for one request, not a persistent dislike or a new impression.
  assert.deepEqual(scoreRecommendedPosts(rows, { viewerId: 9, now }).map(row => row.id), [5,4,3,2,1]);
  assert.equal(scoreRecommendedPosts([rows[1]], { recommendationHead: head, now }).length, 1);
  const { rank } = require('../services/recommendations/RecommendationRanker');
  const aiRows = rank([rows[1],rows[3]], new Map(), {}, {}, now, [], head);
  assert.deepEqual(aiRows.map(entry => entry.post.id), [4,2]);
  for (const bad of [{present_ids:[0]}, {present_ids:['1']}, {present_ids:Array(1025).fill(1)},
    {seen:[{id:2,age_seconds:-1}]}, {seen:Array(257).fill({id:2,age_seconds:0})}, {limit:101}]) {
    assert.equal(readRecommendationHead(bad), null);
  }
});

test('おすすめの価値は到達人数で平滑化し、実反応・選択的なリポストだけを加味する', () => {
  const { recommendationValue, repostEndorsement, engagementRateLift } = require('./recommendationValue');
  const p = {id:4,userId:8,likeCount:2};
  const none = {reach:0,reactors:0,details:0,reposts:[]};
  const rates = (reach,reactors,details=0) => ({...none,reach,reactors,details});
  const value = e => recommendationValue(p,e,{viewerId:10,authorId:8});
  assert.equal(engagementRateLift({...rates(0,100,100),raw:5000}),0);
  assert.equal(value(none),value({...none,raw:1e9,impression_raw_count:1e9}));
  assert.ok(value(rates(30,12,8)) > value(rates(300,12,8)));
  assert.ok(engagementRateLift(rates(1,1,1)) < engagementRateLift(rates(80,30,25)));
  assert.ok(value(rates(200,60)) > value(rates(200,0)));
  assert.ok(value(rates(80,0,40)) > value(rates(80,0,0)));
  assert.equal(engagementRateLift(rates(6,100,100)), engagementRateLift(rates(6,6,6)));
  const endorsement = (actorId, recentCount) => ({actorId,recentCount});
  const score = (rows, extra) => repostEndorsement({...none,reposts:rows}, {viewerId:10,authorId:8,...extra});
  assert.ok(score([endorsement(9,1)]) > score([endorsement(9,32)]));
  assert.equal(score([endorsement(9,1),endorsement(9,1)]),score([endorsement(9,1)]));
  assert.equal(score([endorsement(8,1),endorsement(10,1),endorsement(13,1)],{blockedAuthors:new Set([13])}),0);
  assert.ok(score([endorsement(9,1)],{directFollows:new Set([9])})>score([endorsement(9,1)]));
  assert.equal(recommendationValue({...p,repostCount:1000000},none),recommendationValue(p,none));
  assert.ok(score(Array.from({length:8},(_,i)=>endorsement(20+i,1))) <= 4);
});

test('強い関心一致を維持し、その中で届いた相手から反応のあった投稿が上がる', () => {
  const now=Date.now();
  const posts=[{id:1,userId:1,tags:['料理'],createdAt:now},{id:2,userId:2,tags:['料理'],createdAt:now},
    {id:3,userId:3,tags:['音楽'],createdAt:now,likeCount:100,repostCount:1000}];
  const sig=(reach,reactors)=>({reach,reactors,details:0,reposts:[]});
  const valueEvidence = new Map([[1,sig(70,2)],[2,sig(70,34)],[3,sig(1000,900)]]);
  const ids=topic=>scoreRecommendedPosts(posts,{viewerId:10,keywordProfile:new Map([[topic,12]]),valueEvidence,now}).map(p=>p.id);
  assert.deepEqual(ids('料理'),[2,1,3]);
  assert.equal(ids('音楽')[0],3);
  const noInterest=scoreRecommendedPosts(posts,{viewerId:10,valueEvidence,now,blockedAuthors:new Set([3])});
  assert.deepEqual(noInterest.map(p=>p.id),[2,1]);

  const {rank}=require('../services/recommendations/RecommendationRanker');
  const features=new Map(posts.map(post=>[post.id,{vector:new Map([[post.id===3?'music':'food',1]])}]));
  const profile={genreAffinities:[{genre:'food',score:20,updated_at:new Date(now).toISOString()}]};
  const observations=Array.from({length:8},()=>({vector:new Map([['food',1]]),weight:1}));
  const ranked=rank([...posts],features,profile,{},now,observations,null,valueEvidence,10);
  assert.equal(ranked[0].post.id,2);
  assert.ok(ranked.findIndex(e=>e.post.id===2)<ranked.findIndex(e=>e.post.id===3));
});

test('頻繁な共有の補正は通常投稿・引用ではなく純リポストだけにかかる', () => {
  const { shareFactor, recommendationIdentity } = require('./recommendationValue');
  const now=Date.now();
  const base={id:501,userId:4,createdAt:now,content:'',repostTo:80};
  assert.equal(recommendationIdentity(base),80);
  assert.equal(recommendationIdentity({...base,attachments:[{url:'photo'}]}),501);
  assert.equal(recommendationIdentity({...base,content:'感想'}),501);
  assert.equal(recommendationIdentity({...base,isArticle:true}),501);
  assert.equal(shareFactor({sourceId:80,sharerRecentCount:1}),1);
  assert.ok(shareFactor({sourceId:80,sharerRecentCount:32})<0.85);
  assert.equal(shareFactor({sourceId:null,sharerRecentCount:32}),1);
  const posts=[base,{...base,id:502,userId:5},{...base,id:503,content:'通常投稿',repostTo:null}];
  const e=(sourceId,sharerRecentCount)=>({sourceId,sharerRecentCount,reach:0,reactors:0,details:0,reposts:[]});
  const valueEvidence=new Map([[501,e(80,32)],[502,e(80,1)],[503,e(null,32)]]);
  const ranked=scoreRecommendedPosts(posts,{now,valueEvidence});
  const score=id=>ranked.find(r=>r.id===id).score;
  assert.ok(score(501)<score(502));
  assert.equal(score(503),score(502));
});


test('表示範囲に入った元投稿は別の純リポストでも一時減点し、独立した引用には及ばない', () => {
  const {seenFactor}=require('./recommendationValue');
  const head={seenFactors:new Map([[1,0.25],[2,0.6]])};
  assert.equal(seenFactor(head,2,{sourceId:1}),0.25);
  assert.equal(seenFactor(head,3,{sourceId:1}),0.25);
  assert.equal(seenFactor(head,4,{sourceId:null}),1);
  assert.equal(seenFactor(null,2,{sourceId:1}),1);
});

test('focused topics beat incidental tag matches; diversity covers multiple genuine interests without resetting a short page', () => {
  const now=Date.UTC(2026,0,1);
  const posts=Array.from({length:8},(_,i)=>({id:20-i,userId:40+i,createdAt:now-i*1000,tags:[`head${i}`,i===6?'printmaking':'birding']}));
  posts[7].tags=['gardening'];
  const options={viewerId:1,now,keywordProfile:new Map([['birding',12],['printmaking',12]]),authorDecayPerExtra:.7,authorDecayFloor:.3};
  const page=scoreRecommendedPosts(posts,{...options,limit:posts.length});
  assert.equal(page[0].id,20);
  assert.ok(page.slice(0,3).some(item=>item.id===14));
  assert.equal(page.at(-1).id,13);
  const same={id:1,userId:2,createdAt:now,tags:['birding']};
  const cluttered={...same,id:2,userId:3,tags:['birding','cars','travel','arts','weather','boats','pets','cooking']};
  const [focused,other]=scoreRecommendedPosts([cluttered,same],{...options,limit:2});
  assert.equal(focused.id,1);
  assert.ok(focused.score>other.score);
});

test('著者と話題の減衰後も同点順・別の話題・上限超過分の補充順を保つ', () => {
  const posts = [2,2,2,2,2,2,3,3,4,5,6,7].map((author, i) => post(12 - i, author, {
    tags: [i < 6 ? 'a' : i < 8 ? 'b' : 'c'],
    recommendation_penalty: i < 7 ? 0 : i < 9 ? 0.2 : 1,
  }));
  const rank = (limit, authorDecayFloor) => scoreRecommendedPosts(posts, {
    viewerId: 1, now: Date.UTC(2026, 0, 1), limit, authorDecayPerExtra: 0.7, authorDecayFloor,
    keywordProfile: new Map([['a', 12], ['b', 10]]),
  }).map(item => item.id);
  assert.deepEqual(rank(12, 0.3), [12,6,11,5,10,4,9,3,2,1,8,7]);
  assert.deepEqual(rank(4, 1.2), [12,6,11,10]);
});
