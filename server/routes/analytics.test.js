'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const analytics = require('./analytics');

test('analytics limits post metrics and follower history to the signed-in account', async t => {
	const db = new InMemoryAdapter();
	const author = await db.createUser({ name: 'Author' });
	const reader = await db.createUser({ name: 'Reader' });
	const post = await db.createPost({ userId: author.id, content: 'First' });
	await db.createPost({ userId: reader.id, content: 'Other account' });
	await db.addRawImpressions([post.id]);
	await db.toggleFollow(reader.id, author.id);
	const app = express();
	app.locals.dbAdapter = db;
	app.use('/analytics', analytics);
	const listener = await new Promise(resolve => {
		const server = app.listen(0, '127.0.0.1', () => resolve(server));
	});
	t.after(() => listener.close());
	const session = new SessionManager({ dbAdapter: db });
	const { token } = await session.createSession(author.id);
	const request = (path, authenticated = true) => fetch(
		`http://127.0.0.1:${listener.address().port}/analytics${path}`,
		{ headers: authenticated ? { authorization: `Bearer ${token}` } : {} },
	);
	assert.equal((await request('/overview', false)).status, 401);
	assert.equal((await request('/overview?days=30')).status, 400);
	const response = await request('/overview?days=7');
	assert.equal(response.status, 200);
	assert.equal(response.headers.get('cache-control'), 'private, no-store');
	const result = await response.json();
	assert.equal(result.daily.length, 7);
	assert.equal(result.daily.at(-2).followers, null);
	assert.equal(result.daily.at(-1).followers, 1);
	assert.equal(result.totals.posts, 1);
	assert.equal(result.totals.impressions, 1);
	assert.deepEqual(result.top_posts.map(({ post_id }) => post_id), [post.id]);
	await db.toggleFollow(reader.id, author.id);
	assert.equal((await (await request('/overview')).json()).daily.at(-1).followers, 0);

	const rows = Array.from({ length: 95 }, (_, i) => ({
		id: i + 1, created_at: post.createdAt ?? post.created_at,
		impression_raw_count: '10', like_count: i >= 93 ? 4 : 1, star_count: 1,
	}));
	db.getAccountAnalyticsPosts = async (_userId, _since, _until, after, size) => rows.slice(after, after + size);
	const overview = await (await request('/overview')).json();
	assert.equal(overview.totals.posts, 95);
	assert.equal(overview.totals.engagements, 196);
	assert.equal(overview.daily.at(-1).bookmarks, 95);
	const { posts } = await (await request('/posts?limit=2')).json();
	assert.deepEqual(posts.map(p => [p.post_id, p.engagement_rate]), [[95, 0.5], [94, 0.5]]);
});
