'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { scoreRecommendedPosts } = require('./recommendation');
const { readAuthorExposure, readCandidateReactionIds, opportunityAuthors, opportunityBonus, MAX_BONUS } = require('./authorOpportunity');
const { buildPolicy } = require('./reputationPolicy');

const now = Date.now();
const post = (id, user_id, tags = ['猫'], extra = {}) => ({id,user_id,tags,created_at:new Date(now).toISOString(), ...extra});
const baseline = (posts, extra={}) => scoreRecommendedPosts(posts,{viewerId:99,now,limit:100,keywordProfile:new Map([['猫',12]]),...extra});
const eligibleOpts = (posts, views, profiles, extra={}) => ({
	authorOpportunityExposureCounts:views, opportunityAuthorIds:opportunityAuthors([...new Set(posts.map(p=>p.user_id))],profiles,buildPolicy(),views),
	opportunityViewedPostIds:new Set(), ...extra
});
const scores = rows => new Map(rows.map(p=>[p.id,p.score]));
function delta(posts, views, profiles, extra={}) {
	const before = scores(baseline(posts,extra));
	const after = scores(baseline(posts,eligibleOpts(posts,views,profiles,extra)));
	return new Map([...after].map(([id,score])=>[id,score-before.get(id)]));
}
test('Neutral low-reach chance follows current relevance, not creation date of the account',()=>{
	const posts = [
		post(1,1,['猫'],{author_created_at:'2016-01-01'}), // dormant user returns with a new post
		post(2,2,['猫'],{author_created_at:'2026-12-31'}),
		post(3,3),post(4,4),post(5,5,['野球']),post(6,6),post(7,7),post(8,8),post(9,9)
	];
	const views = new Map([[1,0],[2,0],[3,50],[4,100],[5,0],[6,0],[7,0],[8,0]]);
	const profiles = {6:{v2:true,trust:{rank:'Reliable',score:0}},7:{v2:true,trust:{rank:'Nuisance',score:0}},8:{risk:{score:12}}};
	const d = delta(posts,views,profiles);
	assert.equal(d.get(1),d.get(2));assert.ok(d.get(1)>0 && d.get(1)<=MAX_BONUS);
	assert.ok(Math.abs(d.get(3)*2-d.get(1))<1e-8);
	for (const id of [4,5,6,7,8,9]) assert.equal(d.get(id),0);
	assert.equal(opportunityBonus(0,300,100,true),MAX_BONUS);
	assert.ok(opportunityBonus(0,0.1,0,false)>0);
	assert.equal(opportunityBonus(0,0,0,false),0);
});
test('no bonus for negative, moderated, seen, reacted, own, blocked, reposts or unknown view records',()=>{
	const posts = [post(1,1),post(2,2),post(3,3),post(4,4),post(5,5),
		post(6,6,['猫'],{recommendation_penalty:0.05}),post(7,7,['猫'],{repost_to:1}),
		post(8,8,['猫'],{lock:true}),post(9,9),post(10,10),post(11,99),post(12,12),post(13,13,['嫌い']),post(14,14)];
	const views = new Map(posts.map(p=>[p.user_id,0]));
	const extra = {dislikedPostIds:new Set([1]),dislikedAuthorCounts:new Map([[2,1]]),viewedPostIds:new Set([3]),
		reactedPostIds:new Set([4]),blockedAuthors:new Set([5]),opportunityViewedPostIds:new Set([9]),
		directFollows:new Set([10]), negativeTagCounts:new Map([['嫌い',1]]), keywordProfile:new Map([['猫',12],['嫌い',12]])};
	const d = delta(posts,views,{},extra);
	for (const id of [1,2,3,4,6,7,8,9,10,13]) assert.equal(d.get(id),0);
	assert.ok(!d.has(5) && !d.has(11));assert.ok(d.get(14)>0);
	const unknownViews = delta(posts,views,{}, {...extra,opportunityViewedPostIds:null});
	assert.ok([...unknownViews.values()].every(v=>v===0));
	const seenHead = delta(posts,views,{}, {...extra,recommendationHead:{presentIds:new Set([12]),seenFactors:new Map([[14,0.9]])}});
	assert.equal(seenHead.get(14),0);assert.ok(!seenHead.has(12));
});
test('spam authors cannot get multiple boosts in the same candidate window; stable ranking',()=>{
	const posts = Array.from({length:12},(_,i)=>post(i+1, i<6?1:i,['猫']));
	const views = new Map(posts.map(p=>[p.user_id,0]));
	const d = delta(posts,views,{});
	assert.equal([...d.entries()].filter(([id,v])=>id<=6&&v>0).length,1);
	assert.ok([...d.values()].every(v=>v>=0 && v<=MAX_BONUS));
	const opts = eligibleOpts(posts,views,{});
	assert.deepEqual(baseline(posts,opts).map(p=>p.id),baseline([...posts].reverse(),opts).map(p=>p.id));
});
test('one background database load across viewers, unknown/failure never treated as zero',async()=>{
	const owner={};let resolveLoad;let calls=0;
	const pending = new Promise(r=>{resolveLoad=r});
	const load = ids=> {calls++;assert.equal(ids.length,256);return pending};
	const ids = Array.from({length:800},(_,i)=>i+1);
	assert.equal(readAuthorExposure(owner,ids,load).size,0);
	assert.equal(readAuthorExposure(owner,[1,2,999],load).size,0);
	await Promise.resolve();assert.equal(calls,1);
	resolveLoad([{user_id:2,views:200}]);await owner._authorExposureRefresh;
	assert.deepEqual([...readAuthorExposure(owner,[1,2],load)],[[1,0],[2,200]]);
	const fail = () => Promise.reject(new Error('offline'));
	assert.equal(readAuthorExposure(owner,[999],fail).size,0);
	await owner._authorExposureRefresh;
	assert.equal(readAuthorExposure(owner,[999],fail).size,0);
	assert.ok(owner._authorExposureCache.size<=5000);
});

test('overlapping viewers wait in bounded FIFO instead of repeatedly losing their exposure misses', async()=>{
	const owner={};let release;
	const received=[];
	const load = ids=> {received.push(ids);return new Promise(r=>{release=r})};
	const a=Array.from({length:256},(_,i)=>i+1);
	const b=[1001,1002];
	readAuthorExposure(owner,a,load);
	readAuthorExposure(owner,b,load);
	assert.equal(owner._authorExposurePending.size,2);
	await Promise.resolve();
	release([]);await owner._authorExposureRefresh;
	const c=[2001,2002];
	readAuthorExposure(owner,c,load);
	await Promise.resolve();
	assert.deepEqual(received[1], [...b,...c]);
	assert.equal(readAuthorExposure(owner,b,load).size,0);
	release([{user_id:1001,views:7}]);await owner._authorExposureRefresh;
	assert.deepEqual([...readAuthorExposure(owner,b,load)],[[1001,7],[1002,0]]);
});

test('exact candidate reaction membership accepts SQLite bits and rejects incomplete evidence', async()=>{
	const known={getViewerPostReactions:async()=>[
		{post_id:1,liked_by_me:0,starred_by_me:1,reposted_by_me:0},
		{post_id:2,liked_by_me:false,starred_by_me:false,reposted_by_me:false},
	]};
	assert.deepEqual(await readCandidateReactionIds(known,5,[1,2]),new Set([1]));
	assert.equal(await readCandidateReactionIds(known,5,[1,2,3]),null);
	assert.equal(await readCandidateReactionIds({getViewerPostReactions:async()=>{throw Error('offline')}},5,[1]),null);
});
