'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const InMemoryAdapter = require('./InMemoryAdapter');

async function setupPost() {
	const db = new InMemoryAdapter();
	const author = await db.createUser({ name: 'author' });
	const viewer = await db.createUser({ name: 'viewer' });
	const post = await db.createPost({ userId: author.id, content: 'hello' });
	return { db, author, viewer, post };
}

test('view は 100 倍で数える', async () => {
	const { db, viewer, post } = await setupPost();
	await db.recordImpressions(viewer.id, [post.id], 'view');
	const counts = await db.getImpressionCounts(post.id);
	assert.equal(counts.view, 100);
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

test('detail は 100 人の推定値が誤差の範囲に収まる', async () => {
	const { db, post } = await setupPost();
	for (let i = 0; i < 100; i += 1) {
		const viewer = await db.createUser({ name: `viewer${i}` });
		await db.recordImpressions(viewer.id, [post.id], 'detail');
	}
	const counts = await db.getImpressionCounts(post.id);
	assert.ok(Math.abs(counts.detail - 100) / 100 < 0.12, `detail ${counts.detail}`);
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

test('監査は view を維持し、reaction と detail はスケッチから合わせる', async () => {
	const { db, viewer, post } = await setupPost();
	await db.recordImpressions(viewer.id, [post.id], 'view');
	await db.recordImpressions(viewer.id, [post.id], 'reaction');
	db.impressionCountsByPost.set(post.id, { view: 100, reaction: 999, detail: 999 });
	const healed = await db.auditAndHealPostCounters(post.id);
	assert.equal(healed.impression_view_count, 100);
	assert.equal(healed.impression_reaction_count, 1);
	assert.equal(healed.impression_detail_count, 0);
});
