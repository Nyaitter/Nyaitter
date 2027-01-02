'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const config = require('../config');
const postsRouter = require('./posts');

async function setup(t) {
	const rateLimitEnabled = config.rateLimit.enabled;
	config.rateLimit.enabled = false;
	t.after(() => { config.rateLimit.enabled = rateLimitEnabled; });
	const db = new InMemoryAdapter();
	const app = express();
	app.locals.dbAdapter = db;
	app.use('/posts', postsRouter);
	const server = await new Promise(resolve => {
		const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
	});
	t.after(() => new Promise(resolve => server.close(resolve)));
	async function search(query, { path = '/search', token, ...params } = {}) {
		const qs = new URLSearchParams({ q: query, ...params });
		const response = await fetch(`http://127.0.0.1:${server.address().port}/posts${path}?${qs}`, {
			headers: token ? { authorization: `Bearer ${token}` } : {},
		});
		const body = await response.json();
		assert.equal(response.status, 200, JSON.stringify(body));
		return { ...body, ids: body.posts.map(post => post.id) };
	}
	return { db, search };
}

test('投稿検索は語ごとに著者の公開プロフィール・表示本文・タグを照合する', async t => {
	const { db, search } = await setup(t);
	const author = await db.createUser({ name: 'ねこ', bio: '夜行性' });
	await db.updateUserProfile(author.id, { handle_id: 'cat-garden' });
	const other = await db.createUser({ name: 'いぬ' });
	const byCat = await db.createPost({ userId: author.id, content: 'やりますね', tags: ['園芸'] });
	const catOnly = await db.createPost({ userId: author.id, content: 'おはよう' });
	const byDog = await db.createPost({ userId: other.id, content: 'ねこ やりますね' });
	const missing = await db.createPost({ userId: other.id, content: 'やりますね' });
	assert.deepEqual(new Set((await search('ねこ やりますね')).ids), new Set([byCat.id, byDog.id]));
	assert.deepEqual(new Set((await search('ねこ')).ids), new Set([byCat.id, catOnly.id, byDog.id]));
	assert.deepEqual((await search('CAT-GARDEN 夜行性 園芸')).ids, [byCat.id]);
	assert.deepEqual((await search('content:ねこ やりますね')).ids, [byDog.id]);
	assert.deepEqual((await search('content:"ねこ やりますね"')).ids, [byDog.id]);
	assert.deepEqual((await search('content:園芸')).ids, []);
	assert.deepEqual((await search('me:夜行性 やりますね')).ids, [byCat.id]);
	assert.deepEqual((await search('me:ねこ')).ids, []);
	assert.deepEqual((await search('やりますね -ねこ')).ids, [missing.id]);
	assert.deepEqual(new Set((await search('ねこ やりますね', { path: '/page', mode: 'search', order: 'latest' })).ids),
		new Set([byCat.id, byDog.id]));
});

test('所属グループの検索でもプロフィールを照合し、検索除外を適用する', async t => {
	const { db, search } = await setup(t);
	const viewer = await db.createUser({ name: 'viewer' });
	const author = await db.createUser({ name: 'ねこ' });
	const group = await db.createGroup({
		id: '123e4567-e89b-42d3-a456-426614174001', ownerId: author.id, name: '庭', visibility: 'open',
	});
	await db.createGroupMembership({ groupId: group.id, userId: viewer.id, status: 'active' });
	await db.createGroupMembership({ groupId: group.id, userId: author.id, status: 'active' });
	const post = await db.createPost({ userId: author.id, groupId: group.id, content: 'やりますね' });
	const { token } = await new SessionManager({ dbAdapter: db }).createSession(viewer.id, {});
	assert.deepEqual((await search('ねこ やりますね')).ids, []);
	assert.deepEqual((await search('ねこ やりますね', { token })).ids, [post.id]);
	await db.setUserStatus(author.id, { shadow: true });
	assert.deepEqual((await search('ねこ やりますね', { token })).ids, []);
});

test('from: は完全一致のIDを優先し、表示名とハンドルの部分一致も返す', async t => {
	const { db, search } = await setup(t);
	const viewer = await db.createUser({ name: 'reader' });
	const { token } = await new SessionManager({ dbAdapter: db }).createSession(viewer.id, {});
	const exact = await db.createUser({ name: 'farmer' });
	await db.updateUserProfile(exact.id, { handle_id: 'garden' });
	const byName = await db.createUser({ name: 'garden club' });
	const byHandle = await db.createUser({ name: 'cat' });
	await db.updateUserProfile(byHandle.id, { handle_id: 'garden-cat' });
	const byBio = await db.createUser({ name: 'dog', bio: 'garden' });
	const makePost = (userId, minute) => db.createPost({
		userId, content: 'やりますね', createdAt: new Date(Date.UTC(2026, 0, 1, 0, minute)),
	});
	const exactPost = await makePost(exact.id, 1);
	const byNamePost = await makePost(byName.id, 2);
	const byHandlePost = await makePost(byHandle.id, 3);
	await makePost(byBio.id, 4);
	const first = await search('from:garden やりますね', { token, limit: 1 });
	assert.deepEqual(first.ids, [exactPost.id]);
	assert.ok(first.next_cursor);
	assert.deepEqual((await search('from:garden やりますね', { token, cursor: first.next_cursor })).ids, [byHandlePost.id, byNamePost.id]);
	assert.deepEqual((await search('from:garden やりますね', { token, offset: 1 })).ids, [byHandlePost.id, byNamePost.id]);
	assert.deepEqual((await search('from:garden やりますね', { token, path: '/page', mode: 'search', order: 'latest' })).ids,
		[exactPost.id, byHandlePost.id, byNamePost.id]);
});

test('from: の完全一致は所属グループの投稿でも、全体の部分一致より先に返る', async t => {
	const { db, search } = await setup(t);
	const exact = await db.createUser({ name: 'farmer' });
	await db.updateUserProfile(exact.id, { handle_id: 'garden' });
	const partial = await db.createUser({ name: 'garden club' });
	const viewer = await db.createUser({ name: 'reader' });
	const group = await db.createGroup({
		id: '123e4567-e89b-42d3-a456-426614174001', ownerId: exact.id, name: '庭', visibility: 'open',
	});
	await db.createGroupMembership({ groupId: group.id, userId: viewer.id, status: 'active' });
	await db.createGroupMembership({ groupId: group.id, userId: exact.id, status: 'active' });
	const groupPost = await db.createPost({ userId: exact.id, groupId: group.id, content: 'お知らせ' });
	const publicPost = await db.createPost({ userId: partial.id, content: 'お知らせ' });
	const { token } = await new SessionManager({ dbAdapter: db }).createSession(viewer.id, {});
	const first = await search('from:garden', { token, limit: 1 });
	assert.deepEqual(first.ids, [groupPost.id]);
	assert.ok(first.next_cursor);
	const second = await search('from:garden', { token, cursor: first.next_cursor, limit: 1 });
	assert.deepEqual(second.ids, [publicPost.id]);
	assert.equal(second.has_next, false);
});
