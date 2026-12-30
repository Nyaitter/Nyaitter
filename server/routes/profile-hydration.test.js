'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');

async function fixture(t, prefetch) {
	const db = new InMemoryAdapter();
	const viewer = await db.createUser({ name: 'Viewer' });
	const target = await db.createUser({ name: 'Profile' });
	const pin = await db.createPost({ userId: target.id, content: 'Pinned', createdAt: '2026-01-01T00:00:00Z' });
	const scheduled = await db.createPost({ userId: target.id, content: 'Future', scheduledAt: '2099-01-01T00:00:00Z' });
	const posts = [];
	for (let i = 0; i < 5; i++) {
		posts.push(await db.createPost({ userId: target.id, content: 'Post '+i, createdAt: `2026-01-02T00:00:0${i}Z` }));
	}
	const outsider = await db.createUser({ name: 'Outside' });
	const hidden = await db.createPost({ userId: outsider.id, content: 'Private pin', lock: true });
	if (prefetch) {
		const getProfilePostIds = db.getProfilePostIds.bind(db);
		db.getProfilePostIds = async (options) => {
			const result = await getProfilePostIds(options);
			return { ...result, posts: await Promise.all(result.ids.map((id) => db.getPostById(id))) };
		};
	}
	const windows = [];
	const getProfilePostIds = db.getProfilePostIds.bind(db);
	db.getProfilePostIds = async (options) => {
		windows.push(options.limit);
		return getProfilePostIds(options);
	};
	const requests = [];
	const getPostsByIds = db.getPostsByIds.bind(db);
	db.getPostsByIds = async (ids) => {
		requests.push([...ids]);
		return getPostsByIds(ids);
	};
	const session = await new SessionManager({ dbAdapter: db }).createSession(viewer.id, {});
	const app = express();
	app.locals.dbAdapter = db;
	app.use('/posts', require('./posts'));
	app.use('/users', require('./users'));
	const server = await new Promise(resolve => {
		const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
	});
	t.after(() => server.close());
	const get = async (route) => {
		requests.length = 0;
		windows.length = 0;
		const response = await fetch(`http://127.0.0.1:${server.address().port}${route}`, {
			headers: { authorization: 'Bearer '+session.token },
		});
		assert.equal(response.status, 200);
		return response.json();
	};
	return { target, pin, scheduled, hidden, posts, requests, windows, get };
}

test('prefetched profile rows and the pinned post are hydrated only once', async (t) => {
	const {target,pin,scheduled,hidden,posts,requests,windows,get} = await fixture(t, true);
	const route = `/posts/page?mode=profile&user_id=${target.id}&limit=2`;
	const expected = [posts[4].id,posts[3].id];
	for (const [extra, visible] of [[pin.id, true], [scheduled.id, false], [hidden.id, false], [999999, false]]) {
		const data = await get(route+'&pin_id='+extra);
		assert.deepEqual(data.posts.map(p => p.id), visible ? [...expected, extra] : expected);
		assert.equal(data.meta.requested_count, visible ? 3 : 2);
		assert.equal(data.has_more, true);
		assert.ok(data.next_cursor);
		assert.deepEqual(requests, [[extra]]);
	}
	const legacy = await get(`/users/${target.id}/posts?limit=2`);
	assert.deepEqual(legacy.posts.map(p => p.id), expected);
	assert.deepEqual(requests, []);
	assert.deepEqual(windows, [3]);
});

test('profile can hydrate ID-only adapter results without reloading the same rows', async (t) => {
	const {target,pin,posts,requests,get} = await fixture(t, false);
	const data = await get(`/posts/page?mode=profile&user_id=${target.id}&limit=2&pin_id=${pin.id}`);
	const expected = [posts[4].id,posts[3].id,pin.id];
	assert.deepEqual(data.posts.map(p => p.id), expected);
	assert.deepEqual(requests, [expected]);
});
