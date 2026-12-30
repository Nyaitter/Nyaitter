'use strict';

// 第100ラウンドの回帰テスト。InMemory + 実ルーター。
// 146: 発見ページの候補チャンク適応拡大。147: プロフィール投稿一覧の不可視窓の直列化省略。
// 148: 返信一覧の取得窓拡大。149: 一括取得・メトリクスの可視性コンテキスト使い回し。
// 145: おすすめの付随取得は初回ページ限定であることの固定（実装なし・前提の確認）。

const assert = require('node:assert/strict');
const { test, beforeEach } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const ConnectionManager = require('../services/realtime/ConnectionManager');
const timelineCacheManager = require('../utils/TimelineCacheManager');
const config = require('../config');

config.dm.e2eEnabled = false;

// タイムラインキャッシュはプロセス全体で共有されるため、テストごとに消す。
beforeEach(() => timelineCacheManager.clear());

const BASE_TIME = new Date('2026-12-17T00:00:00Z').getTime();
const at = (minutes) => new Date(BASE_TIME + minutes * 60000).toISOString();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function listen(app) {
	const server = await new Promise((resolve) => {
		const s = app.listen(0, '127.0.0.1', () => resolve(s));
	});
	return { server, base: `http://127.0.0.1:${server.address().port}` };
}

async function call(base, method, path, token, body = undefined) {
	const headers = { origin: base };
	if (token) headers.authorization = `Bearer ${token}`;
	if (body !== undefined) headers['content-type'] = 'application/json';
	const res = await fetch(`${base}${path}`, {
		method, headers, body: body === undefined ? undefined : JSON.stringify(body),
	});
	let parsed = null;
	try { parsed = await res.json(); } catch (_) { parsed = null; }
	await sleep(150);
	return { status: res.status, body: parsed };
}

function countCalls(db, names) {
	const counts = {};
	for (const name of names) {
		counts[name] = 0;
		if (typeof db[name] === 'function') {
			const original = db[name].bind(db);
			db[name] = async (...args) => {
				counts[name] += 1;
				return original(...args);
			};
		}
	}
	return counts;
}

async function makeUsers(db, names, settingsByName = {}) {
	const users = {};
	for (const name of names) {
		users[name] = await db.createUser({ name, settings: settingsByName[name] || {} });
	}
	const sm = new SessionManager({ dbAdapter: db });
	const tokens = {};
	for (const name of names) {
		const session = await sm.createSession(users[name].id, {});
		tokens[name] = session.token;
	}
	return { users, tokens };
}

function mount(db) {
	const app = express();
	app.use(express.json());
	app.locals.dbAdapter = db;
	app.locals.realtime = new ConnectionManager();
	app.use('/posts', require('./posts'));
	app.use('/users', require('./users'));
	return app;
}

async function seedPosts(db, userId, count, startMinute, options = {}) {
	const ids = [];
	for (let i = 0; i < count; i += 1) {
		const post = await db.createPost({
			userId, content: `post ${i} by ${userId}`, createdAt: at(startMinute + i), lock: options.lockEvery != null && i % options.lockEvery === 0,
		});
		ids.push(post.id);
	}
	return ids;
}

test('146: 可視性落ちの多いタイムラインは候補取得の往復が減り、返す投稿は変わらない', async (t) => {
	const db = new InMemoryAdapter();
	const counts = countCalls(db, ['getTimelinePostIds', 'getPostsByIds']);
	const { users, tokens } = await makeUsers(db, ['viewer', 'pub1', 'pub2']);
	const locked = await db.createUser({ name: 'locked', settings: { lock: true } });
	for (const author of [locked, users.pub1, users.pub2]) await db.toggleFollow(users.viewer.id, author.id);
	await seedPosts(db, locked.id, 100, 1000);
	await seedPosts(db, users.pub1.id, 3, 100);
	await seedPosts(db, users.pub2.id, 2, 200);
	const { server, base } = await listen(mount(db));
	t.after(() => server.close());
	const res = await call(base, 'GET', '/posts/page?mode=timeline&tab=following&limit=20', tokens.viewer);
	assert.equal(res.status, 200);
	assert.deepEqual(res.body.posts.map((p) => p.id), [105, 104, 103, 102, 101]);
	assert.equal(res.body.has_more, false);
	assert.ok(counts.getTimelinePostIds <= 3, `expected <= 3 chunk fetches, got ${counts.getTimelinePostIds}`);
	assert.ok(counts.getPostsByIds <= 3, `expected <= 3 post fetches, got ${counts.getPostsByIds}`);
});

test('146: 見える投稿ばかりのページは窓を広げず1回の取得で済む', async (t) => {
	const db = new InMemoryAdapter();
	const counts = countCalls(db, ['getTimelinePostIds']);
	const { users, tokens } = await makeUsers(db, ['viewer', 'pub1']);
	await db.toggleFollow(users.viewer.id, users.pub1.id);
	await seedPosts(db, users.pub1.id, 30, 0);
	const { server, base } = await listen(mount(db));
	t.after(() => server.close());
	const res = await call(base, 'GET', '/posts/page?mode=timeline&tab=following&limit=20', tokens.viewer);
	assert.equal(res.status, 200);
	assert.equal(res.body.posts.length, 20);
	assert.equal(counts.getTimelinePostIds, 1);
});

test('タイムラインは取得済みの引用元を再取得せずに表示する', async (t) => {
	const db = new InMemoryAdapter();
	const { users, tokens } = await makeUsers(db, ['viewer', 'author', 'quoter']);
	await db.toggleFollow(users.viewer.id, users.quoter.id);
	const original = await db.createPost({ userId: users.author.id, content: 'original', createdAt: at(0) });
	const quote = await db.createPost({
		userId: users.quoter.id, content: 'quote', repostTo: original.id, createdAt: at(1),
	});
	const originals = t.mock.method(db, 'getPostsByIds');
	const references = t.mock.method(db, 'getPostReferencesByIds');
	const { server, base } = await listen(mount(db));
	t.after(() => server.close());

	const result = await call(base, 'GET', '/posts?tab=following', tokens.viewer);
	assert.equal(result.status, 200);
	assert.deepEqual(result.body.posts.map((post) => post.id), [quote.id]);
	assert.equal(result.body.posts[0].reposted_post.id, original.id);
	assert.equal(result.body.posts[0].reposted_post.content, 'original');
	assert.equal(originals.mock.calls.filter((call) => call.arguments[0].includes(original.id)).length, 1);
	assert.equal(references.mock.callCount(), 0);
});

test('147: 鍵アカウントのプロフィールは不可視の窓を直列化せず0件を返す', async (t) => {
	const db = new InMemoryAdapter();
	const counts = countCalls(db, ['getProfilePostIds', 'getPostsByIds', 'getReputationProfiles', 'getUsersGroupBadgesBatch']);
	const { tokens } = await makeUsers(db, ['viewer']);
	const locked = await db.createUser({ name: 'locked', settings: { lock: true } });
	await seedPosts(db, locked.id, 300, 0);
	const { server, base } = await listen(mount(db));
	t.after(() => server.close());
	const res = await call(base, 'GET', `/users/${locked.id}/posts?limit=30`, tokens.viewer);
	assert.equal(res.status, 200);
	assert.deepEqual(res.body.posts, []);
	assert.equal(res.body.has_more, false);
	// 鍵投稿はアダプタ段階で除外されるため、窓の取得は1回で済み、
	// 不可視の投稿の直列化は起きない。
	assert.equal(counts.getProfilePostIds, 1);
	assert.equal(counts.getPostsByIds, 0);
	assert.equal(counts.getReputationProfiles, 0);
	assert.equal(counts.getUsersGroupBadgesBatch, 0);
});

test('147: 公開・鍵混じりのプロフィールは欠け・重複なく最後まで辿れる', async (t) => {
	const db = new InMemoryAdapter();
	const { tokens } = await makeUsers(db, ['viewer']);
	const mixed = await db.createUser({ name: 'mixed' });
	const expected = [];
	for (let i = 0; i < 150; i += 1) {
		const post = await db.createPost({
			userId: mixed.id, content: `mixed ${i}`, createdAt: at(i), lock: i % 3 === 0,
		});
		if (i % 3 !== 0) expected.unshift(post.id);
	}
	const { server, base } = await listen(mount(db));
	t.after(() => server.close());
	const collected = [];
	let cursor = null;
	for (let page = 0; page < 10; page += 1) {
		const q = cursor ? `?limit=30&cursor=${encodeURIComponent(cursor)}` : '?limit=30';
		const res = await call(base, 'GET', `/users/${mixed.id}/posts${q}`, tokens.viewer);
		assert.equal(res.status, 200);
		collected.push(...res.body.posts.map((p) => p.id));
		if (!res.body.has_more || !res.body.next_cursor) break;
		cursor = res.body.next_cursor;
	}
	assert.deepEqual(collected, expected);
	assert.equal(new Set(collected).size, collected.length);
});

test('148: 可視性落ちの多い返信一覧は窓が広がり、返す返信は変わらない', async (t) => {
	const db = new InMemoryAdapter();
	const counts = countCalls(db, ['getReplyPostIds', 'getThreadReplyPostIds', 'getPostsByIds']);
	const { users, tokens } = await makeUsers(db, ['viewer', 'pub1', 'pub2']);
	const locked = await db.createUser({ name: 'locked', settings: { lock: true } });
	const parent = await db.createPost({ userId: users.pub1.id, content: 'parent', createdAt: at(0) });
	for (let i = 0; i < 3; i += 1) {
		await db.createPost({ userId: users.pub1.id, content: `public reply ${i}`, replyTo: parent.id, createdAt: at(100 + i) });
	}
	for (let i = 0; i < 2; i += 1) {
		await db.createPost({ userId: users.pub2.id, content: `public reply b${i}`, replyTo: parent.id, createdAt: at(200 + i) });
	}
	for (let i = 0; i < 100; i += 1) {
		await db.createPost({ userId: locked.id, content: `locked reply ${i}`, replyTo: parent.id, createdAt: at(1000 + i) });
	}
	const { server, base } = await listen(mount(db));
	t.after(() => server.close());
	const replies = await call(base, 'GET', `/posts/${parent.id}/replies?limit=20`, tokens.viewer);
	assert.equal(replies.status, 200);
	assert.deepEqual(replies.body.replies.map((p) => p.id), [6, 5, 4, 3, 2]);
	assert.equal(replies.body.has_more, false);
	assert.ok(counts.getReplyPostIds <= 2, `expected <= 2 reply fetches, got ${counts.getReplyPostIds}`);
	const thread = await call(base, 'GET', `/posts/${parent.id}/thread?limit=50`, tokens.viewer);
	assert.equal(thread.status, 200);
	assert.deepEqual(thread.body.replies.map((p) => p.id), [6, 5, 4, 3, 2]);
	assert.equal(counts.getThreadReplyPostIds, 2);
});

test('148: 返信一覧のカーソル送りで欠け・重複なく最後まで辿れる', async (t) => {
	const db = new InMemoryAdapter();
	const { users, tokens } = await makeUsers(db, ['viewer', 'pub1']);
	const parent = await db.createPost({ userId: users.pub1.id, content: 'parent', createdAt: at(0) });
	for (let i = 0; i < 60; i += 1) {
		await db.createPost({ userId: users.pub1.id, content: `reply ${i}`, replyTo: parent.id, createdAt: at(100 + i) });
	}
	const { server, base } = await listen(mount(db));
	t.after(() => server.close());
	const collected = [];
	let cursor = null;
	for (let page = 0; page < 5; page += 1) {
		const q = cursor ? `?limit=20&cursor=${encodeURIComponent(cursor)}` : '?limit=20';
		const res = await call(base, 'GET', `/posts/${parent.id}/replies${q}`, tokens.viewer);
		assert.equal(res.status, 200);
		collected.push(...res.body.replies.map((p) => p.id));
		if (!res.body.has_more || !res.body.next_cursor) break;
		cursor = res.body.next_cursor;
	}
	assert.equal(collected.length, 60);
	assert.equal(new Set(collected).size, 60);
	assert.deepEqual(collected, collected.slice().sort((a, b) => b - a));
});

test('149: hydrate は300件を順序どおり返し、可視性コンテキストの取得は1回だけ', async (t) => {
	const db = new InMemoryAdapter();
	const counts = countCalls(db, ['getPostsByIds', 'getPostAuthorsByIds', 'getViewerRelationshipSnapshot']);
	const { users, tokens } = await makeUsers(db, ['viewer', 'a1', 'a2', 'a3']);
	const authors = [users.a1, users.a2, users.a3];
	const ids = [];
	for (let i = 0; i < 300; i += 1) {
		const post = await db.createPost({
			userId: authors[i % authors.length].id, content: `bulk ${i}`, createdAt: at(i),
		});
		ids.push(post.id);
	}
	const { server, base } = await listen(mount(db));
	t.after(() => server.close());
	const res = await call(base, 'POST', '/posts/hydrate', tokens.viewer, { post_ids: ids });
	assert.equal(res.status, 200);
	assert.deepEqual(res.body.posts.map((p) => p.id), ids);
	assert.equal(counts.getPostsByIds, 1);
	assert.equal(counts.getPostAuthorsByIds, 1);
	assert.equal(counts.getViewerRelationshipSnapshot, 1);
});

test('149: metrics は hydrate と同じ可視性コンテキストの使い回しで、返す順序は変わらない', async (t) => {
	const db = new InMemoryAdapter();
	const counts = countCalls(db, ['getPostsByIds', 'getPostAuthorsByIds', 'getViewerRelationshipSnapshot']);
	const { users, tokens } = await makeUsers(db, ['viewer', 'a1']);
	const ids = [];
	for (let i = 0; i < 300; i += 1) {
		const post = await db.createPost({ userId: users.a1.id, content: `bulk ${i}`, createdAt: at(i) });
		ids.push(post.id);
	}
	const { server, base } = await listen(mount(db));
	t.after(() => server.close());
	const res = await call(base, 'POST', '/posts/metrics', tokens.viewer, { post_ids: ids });
	assert.equal(res.status, 200);
	assert.deepEqual(res.body.metrics.map((m) => m.post_id), ids);
	assert.equal(counts.getPostsByIds, 1);
	assert.equal(counts.getPostAuthorsByIds, 1);
	assert.equal(counts.getViewerRelationshipSnapshot, 1);
});

test('inline metrics keep each viewer’s own current like and bookmark in one batch', async (t) => {
	const db = new InMemoryAdapter();
	const { users, tokens } = await makeUsers(db, ['viewer', 'other', 'author']);
	const like = await db.createPost({ userId: users.author.id, content: 'liked' });
	const star = await db.createPost({ userId: users.author.id, content: 'bookmarked' });
	const { server, base } = await listen(mount(db));
	t.after(() => server.close());

	assert.equal((await call(base, 'POST', `/posts/${like.id}/like`, tokens.viewer)).body.liked, true);
	assert.equal((await call(base, 'POST', `/posts/${star.id}/star`, tokens.viewer)).body.starred, true);
	const counts = countCalls(db, ['getViewerPostReactions', 'getPostMetricsBatch']);
	async function metrics(token) {
		const response = await call(base, 'POST', '/posts/metrics', token, { post_ids: [star.id, like.id] });
		assert.equal(response.status, 200);
		return response.body.metrics.map((row) => [
			row.post_id, row.liked_by_me, row.starred_by_me, row.like_count, row.star_count,
		]);
	}
	assert.deepEqual(await metrics(tokens.viewer), [[star.id, false, true, 0, 1], [like.id, true, false, 1, 0]]);
	assert.deepEqual(await metrics(tokens.other), [[star.id, false, false, 0, 1], [like.id, false, false, 1, 0]]);
	assert.equal((await call(base, 'POST', `/posts/${like.id}/like`, tokens.viewer)).body.liked, false);
	assert.equal((await call(base, 'POST', `/posts/${star.id}/star`, tokens.viewer)).body.starred, false);
	assert.deepEqual(await metrics(tokens.viewer), [[star.id, false, false, 0, 0], [like.id, false, false, 0, 0]]);
	assert.deepEqual(counts, { getViewerPostReactions: 3, getPostMetricsBatch: 0 });
});

test('145: おすすめはページごとに候補取得が1回ずつで、2ページ目も初回と同じ形で返る', async (t) => {
	const db = new InMemoryAdapter();
	const counts = countCalls(db, ['getRecommendedPostIds']);
	const { users, tokens } = await makeUsers(db, ['viewer', 'a1', 'a2']);
	await db.toggleFollow(users.viewer.id, users.a1.id);
	const authors = [users.a1, users.a2];
	for (let i = 0; i < 120; i += 1) {
		await db.createPost({
			userId: authors[i % authors.length].id, content: `rec ${i}`, createdAt: at(i),
		});
	}
	const { server, base } = await listen(mount(db));
	t.after(() => server.close());
	const p1 = await call(base, 'GET', '/posts/page?mode=recommended&tab=foryou&limit=30', tokens.viewer);
	assert.equal(p1.status, 200);
	assert.equal(p1.body.posts.length, 30);
	assert.equal(counts.getRecommendedPostIds, 1);
	const p2 = await call(base, 'GET', '/posts/page?mode=recommended&tab=foryou&limit=30&offset=30', tokens.viewer);
	assert.equal(p2.status, 200);
	assert.equal(p2.body.posts.length, 30);
	assert.equal(counts.getRecommendedPostIds, 2);
});
