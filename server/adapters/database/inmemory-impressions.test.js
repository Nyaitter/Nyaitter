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
