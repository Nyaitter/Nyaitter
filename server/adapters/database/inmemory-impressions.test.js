'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const InMemoryAdapter = require('./InMemoryAdapter');

async function setupPost() {
	const db = new InMemoryAdapter();
	let nextUserId = 1;
	db._allocateUserId = () => nextUserId++;
	const author = await db.createUser({ name: 'author' });
	const viewer = await db.createUser({ name: 'viewer' });
	const post = await db.createPost({ userId: author.id, content: 'hello' });
	return { db, author, viewer, post };
}

test('view は同じ利用者の重複を数えず、人数ちょうどになる', async () => {
	const { db, viewer, post } = await setupPost();
	await db.recordImpressions(viewer.id, [post.id], 'view');
	await db.recordImpressions(viewer.id, [post.id], 'view');
	const other = await db.createUser({ name: 'other' });
	await db.recordImpressions(other.id, [post.id], 'view');
	const counts = await db.getImpressionCounts(post.id);
	assert.equal(counts.view, 2);
});

test('reaction は同じ利用者の重複を数えない', async () => {
	const { db, viewer, post } = await setupPost();
	await db.recordImpressions(viewer.id, [post.id], 'reaction');
	await db.recordImpressions(viewer.id, [post.id], 'reaction');
	const other = await db.createUser({ name: 'other' });
	await db.recordImpressions(other.id, [post.id], 'reaction');
	const counts = await db.getImpressionCounts(post.id);
	assert.equal(counts.reaction, 2);
});

test('detail は 100 人をちょうど 100 と数える', async () => {
	const { db, post } = await setupPost();
	let firstViewerId = null;
	for (let i = 0; i < 100; i += 1) {
		const viewer = await db.createUser({ name: `viewer${i}` });
		if (firstViewerId == null) firstViewerId = viewer.id;
		await db.recordImpressions(viewer.id, [post.id], 'detail');
	}
	await db.recordImpressions(firstViewerId, [post.id], 'detail');
	const counts = await db.getImpressionCounts(post.id);
	assert.equal(counts.detail, 100);
});

test('直近閲覧は上限 1000 件で古い分が刈られる', async () => {
	const { db, viewer } = await setupPost();
	const ids = [];
	for (let i = 0; i < 1001; i += 1) ids.push(10000 + i);
	await db.recordRecentViews(viewer.id, ids);
	const viewed = await db.getViewedPostIds(viewer.id, ids);
	assert.equal(viewed.size, 1000);
	assert.equal(viewed.has(10000), false);
	assert.equal(viewed.has(11000), true);
});

test('直近閲覧は見直すと新しい側に残る', async () => {
	const { db, viewer } = await setupPost();
	const ids = [];
	for (let i = 0; i < 1000; i += 1) ids.push(20000 + i);
	await db.recordRecentViews(viewer.id, ids);
	await db.recordRecentViews(viewer.id, [20000]);
	await db.recordRecentViews(viewer.id, [21000]);
	const viewed = await db.getViewedPostIds(viewer.id, [...ids, 21000]);
	assert.equal(viewed.size, 1000);
	assert.equal(viewed.has(20000), true);
	assert.equal(viewed.has(20001), false);
	assert.equal(viewed.has(21000), true);
});

test('見た投稿はおすすめで割り引かれて下がる', async () => {
	const db = new InMemoryAdapter();
	const author = await db.createUser({ name: 'author' });
	const viewer = await db.createUser({ name: 'viewer' });
	const older = await db.createPost({ userId: author.id, content: 'older' });
	const newer = await db.createPost({ userId: author.id, content: 'newer' });
	const before = await db.getRecommendedPostIds({ viewerId: viewer.id, limit: 10 });
	assert.deepEqual(before.ids, [newer.id, older.id]);
	// 表示の記録は view の数えと直近閲覧の両方へ残る。
	await db.recordImpressions(viewer.id, [newer.id], 'view');
	await db.recordRecentViews(viewer.id, [newer.id]);
	const after = await db.getRecommendedPostIds({ viewerId: viewer.id, limit: 10 });
	assert.deepEqual(after.ids, [older.id, newer.id]);
});

test('監査は 3 経路とも bitmap から数え直す', async () => {
	const { db, viewer, post } = await setupPost();
	await db.recordImpressions(viewer.id, [post.id], 'view');
	await db.recordImpressions(viewer.id, [post.id], 'reaction');
	await db.recordImpressions(viewer.id, [post.id], 'detail');
	db.impressionCountsByPost.set(post.id, { view: 100, reaction: 999, detail: 999 });
	const healed = await db.auditAndHealPostCounters(post.id);
	assert.equal(healed.impression_view_count, 1);
	assert.equal(healed.impression_reaction_count, 1);
	assert.equal(healed.impression_detail_count, 1);
});

test('recommendation evidence uses canonical public wrappers, excluding duplicates, private, future and expressive quotes', async () => {
	const {db, author, viewer, post} = await setupPost();
	await db.recordImpressions(viewer.id,[post.id],'view');
	await db.recordImpressions(viewer.id,[post.id],'view');
	await db.recordImpressions(viewer.id,[post.id],'reaction');
	await db.recordImpressions(viewer.id,[post.id],'detail');
	post.impression_raw_count=40000;
	const wrapper=await db.repostPost(viewer.id,post.id);
	const now=Date.now();
	const actors=[viewer];
	for(let i=0;i<10;i++) actors.push(await db.createUser({name:'actor'+i}));
	const put=(actor,source,offset,other={})=>db.createPost({userId:actor.id,repostTo:source,content:'',createdAt:new Date(now+offset),...other});
	for(let i=1;i<actors.length;i++) await put(actors[i],post.id,-i*100);
	const duplicate=await put(viewer,post.id,10);
	await put(author,post.id,20);
	const special=[];
	for(let i=0;i<5;i++) special.push(await db.createUser({name:'special'+i}));
	const text=await put(special[0],post.id,20,{content:'quote'});
	const media=await put(special[1],post.id,20,{attachments:[{url:'image'}]});
	const future=await put(special[2],post.id,20,{scheduledAt:new Date(now+999999).toISOString()});
	await put(special[3],post.id,20,{visibility:'followers'});
	db.users.get(special[4].id).shadow=true;
	await put(special[4],post.id,20);
	for(let i=0;i<40;i++) {
		const target=await db.createPost({userId:author.id,content:'target'+i});
		await put(viewer,target.id,-10000);
		if(i===0) await put(actors[1],target.id,-31*86400000);
	}
	let evidence=(await db.getRecommendationValueEvidence([post,post])).get(post.id);
	assert.deepEqual(evidence,{
		reach:1,reactors:1,details:1,sourceId:null,sharerRecentCount:0,
		reposts:actors.slice(0,8).map((actor,index)=>({actorId:actor.id,recentCount:index===0?32:1})),
	});
	const rows=await db.getRecommendationValueEvidence([wrapper,text,media,future]);
	assert.equal(rows.get(wrapper.id).sourceId,post.id);
	assert.equal(rows.get(wrapper.id).sharerRecentCount,32);
	for(const q of [text,media,future]) assert.equal(rows.get(q.id).sourceId,null);
	await db.deletePost(wrapper.id,viewer.id);
	await db.deletePost(duplicate.id,viewer.id);
	evidence=(await db.getRecommendationValueEvidence([post])).get(post.id);
	assert.equal(evidence.reposts.some(r=>r.actorId===viewer.id),false);
	await db.repostPost(viewer.id,post.id);
	evidence=(await db.getRecommendationValueEvidence([post])).get(post.id);
	assert.equal(evidence.reposts.filter(r=>r.actorId===viewer.id).length,1);
});

test('physical caps apply before scoring and protect the oldest hidden/quote-heavy cases', async () => {
	const {db,author,viewer,post}=await setupPost();
	const other=await db.createUser({name:'other'});
	const now=Date.now();
	const wrapper=await db.createPost({userId:viewer.id,repostTo:post.id,content:'',createdAt:new Date(now-2000)});
	const article=await db.createPost({userId:other.id,repostTo:post.id,isArticle:true,content:'',createdAt:new Date(now-1000)});
	for(let i=0;i<40;i++) await db.createPost({userId:other.id,repostTo:post.id,content:'quote',createdAt:new Date(now+i)});
	for(let i=0;i<64;i++) await db.createPost({userId:viewer.id,content:'own',createdAt:new Date(now+i)});
	const rows=await db.getRecommendationValueEvidence([post,wrapper,article]);
	assert.deepEqual(rows.get(post.id).reposts,[]);
	assert.equal(rows.get(wrapper.id).sourceId,post.id);
	assert.equal(rows.get(wrapper.id).sharerRecentCount,0);
	assert.equal(rows.get(article.id).sourceId,null);
});
