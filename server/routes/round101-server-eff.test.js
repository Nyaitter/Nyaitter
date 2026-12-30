'use strict';

// 第101ラウンドの回帰テスト。InMemory + 実ルーター。
// 150: 検索マージの窓走査。151: グループ投稿一覧の窓走査。152: ハッシュタグ検索の短時間キャッシュ。
// 153: 未読数のバッチ取得。154: グループアナウンス通知のページ処理。155: 投稿購読者の mode 絞り。
// 156: 離脱・禁止時のストリーム見直し待ち。157: 予約投稿の削除と発行の競合。158: since_id 絞り。
// 159: profile モードの予約投稿。160: スペースのグループ資格キャッシュ無効化。
// 181: メディア一覧の窓走査。182: いいね・スター一覧の窓走査。183: 返信一覧の窓走査。
// 184: 引用一覧の窓走査。192: リポスト一覧の窓走査。193: おすすめモードの空ページ。
// 194: プロフィール投稿一覧の窓走査。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const ConnectionManager = require('../services/realtime/ConnectionManager');
const PostActionQueue = require('../services/PostActionQueue');
const { startScheduledPostPublisher } = require('../services/ScheduledPostPublisher');
const { processCreatePostAction, processDeletePostAction } = require('../services/PostActionProcessor');
const config = require('../config');

config.dm.e2eEnabled = false;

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

function mount(db) {
	const app = express();
	app.use(express.json());
	app.locals.dbAdapter = db;
	app.locals.realtime = new ConnectionManager();
	app.use('/posts', require('./posts'));
	app.use('/users', require('./users'));
	app.use('/groups', require('./groups'));
	return app;
}

// 可視の投稿を先に作り、見えない投稿を後に作る。新しい順に走査されるため、
// 除外がアダプタ段階になければ見えない分だけ窓を消費する。
async function buildFixture(db) {
	const viewer = await db.createUser({ name: 'viewer' });
	const plain = await db.createUser({ name: 'plain', settings: { show_like: true, show_star: true } });
	const plain2 = await db.createUser({ name: 'plain2' });
	const blockedByViewer = await db.createUser({ name: 'blockedByViewer' });
	const blocksViewer = await db.createUser({ name: 'blocksViewer' });
	const locked = await db.createUser({ name: 'locked', settings: { lock: true } });
	const lockedMutual = await db.createUser({ name: 'lockedMutual', settings: { lock: true } });
	const shadowFollowed = await db.createUser({ name: 'shadowFollowed' });
	const mutedUser = await db.createUser({ name: 'mutedUser' });
	const schedAuthor = await db.createUser({ name: 'schedAuthor' });
	const outsider = await db.createUser({ name: 'outsider' });

	db.users.get(viewer.id).block = [blockedByViewer.id];
	db.users.get(blocksViewer.id).block = [viewer.id];
	db.users.get(shadowFollowed.id).shadow = true;
	await db.toggleFollow(viewer.id, lockedMutual.id);
	await db.toggleFollow(lockedMutual.id, viewer.id);
	await db.toggleFollow(viewer.id, shadowFollowed.id);
	await db.toggleMute(viewer.id, mutedUser.id);

	const gA = await db.createGroup({ id: '123e4567-e89b-42d3-a456-426614174000', ownerId: viewer.id, name: 'gA', visibility: 'open' });
	const gB = await db.createGroup({ id: '123e4567-e89b-42d3-a456-426614174001', ownerId: outsider.id, name: 'gB', visibility: 'open' });
	for (const u of [viewer, plain, plain2, blockedByViewer, blocksViewer, locked, lockedMutual,
		shadowFollowed, mutedUser, schedAuthor]) {
		await db.createGroupMembership({ groupId: gA.id, userId: u.id, status: 'active' });
	}
	await db.createGroupMembership({ groupId: gB.id, userId: outsider.id, status: 'active' });

	const mk = (author, content, opts = {}) => db.createPost({ userId: author.id, content, ...opts });
	const future = new Date(Date.now() + 3600 * 1000).toISOString();
	const img = (n) => [{ id: `a${n}`, key: `attachments/k${n}`, type: 'image' }];

	const groupVisible = [];
	for (let i = 0; i < 5; i += 1) groupVisible.push((await mk(plain, `zzsearchword grouplist visible ${i}`, { groupId: gA.id })).id);
	for (let i = 0; i < 15; i += 1) groupVisible.push((await mk(locked, `zzsearchword grouplist locked ${i}`, { groupId: gA.id })).id);
	for (let i = 0; i < 30; i += 1) await mk(blockedByViewer, `zzsearchword grouplist blocked ${i}`, { groupId: gA.id });
	for (let i = 0; i < 30; i += 1) await mk(schedAuthor, `zzsearchword grouplist scheduled ${i}`, { groupId: gA.id, scheduledAt: future });
	const announceVisible = [];
	for (let i = 0; i < 3; i += 1) announceVisible.push((await mk(plain, `announce visible ${i}`, { groupId: gA.id, groupAnnouncement: true })).id);
	for (let i = 0; i < 20; i += 1) await mk(blockedByViewer, `announce blocked ${i}`, { groupId: gA.id, groupAnnouncement: true });
	for (let i = 0; i < 20; i += 1) await mk(schedAuthor, `announce scheduled ${i}`, { groupId: gA.id, groupAnnouncement: true, scheduledAt: future });

	const mediaVisible = [];
	for (let i = 0; i < 5; i += 1) mediaVisible.push((await mk(schedAuthor, `media visible ${i}`, { attachments: img(1000 + i) })).id);
	for (let i = 0; i < 20; i += 1) await mk(schedAuthor, `media scheduled ${i}`, { attachments: img(2000 + i), scheduledAt: future });

	const likeVisible = [];
	const likeTargets = [];
	for (let i = 0; i < 5; i += 1) { const p = await mk(plain, `like visible ${i}`); likeVisible.push(p.id); likeTargets.push(p); }
	for (let i = 0; i < 15; i += 1) likeTargets.push(await mk(blockedByViewer, `like blocked ${i}`));
	for (let i = 0; i < 15; i += 1) likeTargets.push(await mk(locked, `like locked ${i}`));
	for (let i = 0; i < 15; i += 1) likeTargets.push(await mk(schedAuthor, `like scheduled ${i}`, { scheduledAt: future }));
	for (const [index, p] of likeTargets.entries()) {
		await db.toggleLike(plain.id, p.id); await db.toggleStar(plain.id, p.id);
		const at = new Date(Date.UTC(2026,0,1,0,0,index)).toISOString();
		db.likes.set(`${plain.id}:${p.id}`, at); db.stars.set(`${plain.id}:${p.id}`, at);
	}

	const root = await mk(plain, 'reply root');
	const replyVisible = [];
	for (let i = 0; i < 5; i += 1) replyVisible.push((await mk(plain, `reply visible ${i}`, { replyTo: root.id })).id);
	for (let i = 0; i < 12; i += 1) await mk(blockedByViewer, `reply blocked ${i}`, { replyTo: root.id });
	for (let i = 0; i < 11; i += 1) await mk(locked, `reply locked ${i}`, { replyTo: root.id });
	for (let i = 0; i < 11; i += 1) await mk(schedAuthor, `reply scheduled ${i}`, { replyTo: root.id, scheduledAt: future });
	for (let i = 0; i < 11; i += 1) await mk(mutedUser, `reply muted ${i}`, { replyTo: root.id });

	const quoted = await mk(plain, 'quoted original');
	const quoteVisible = [];
	for (let i = 0; i < 5; i += 1) quoteVisible.push((await mk(plain, `quote visible ${i}`, { repostTo: quoted.id })).id);
	for (let i = 0; i < 50; i += 1) await mk(blockedByViewer, `quote blocked ${i}`, { repostTo: quoted.id });
	for (let i = 0; i < 50; i += 1) await mk(locked, `quote locked ${i}`, { repostTo: quoted.id });
	for (let i = 0; i < 50; i += 1) await mk(schedAuthor, `quote scheduled ${i}`, { repostTo: quoted.id, scheduledAt: future });

	const reposted = await mk(plain, 'reposted original');
	const invisibleReposters = [];
	for (let i = 0; i < 25; i += 1) {
		const u = await db.createUser({ name: `repBlocked${i}` });
		invisibleReposters.push(u);
		db.users.get(viewer.id).block.push(u.id);
	}
	for (let i = 0; i < 25; i += 1) {
		const u = await db.createUser({ name: `repLocked${i}`, settings: { lock: true } });
		invisibleReposters.push(u);
	}
	const repostVisibleUserIds = [viewer, plain, plain2, lockedMutual, shadowFollowed].map((u) => Number(u.id));
	for (const u of [viewer, plain, plain2, lockedMutual, shadowFollowed]) await db.repostPost(u.id, reposted.id);
	for (const u of invisibleReposters) await db.repostPost(u.id, reposted.id);

	const profileVisible = [];
	for (let i = 0; i < 25; i += 1) profileVisible.push((await mk(schedAuthor, `profile visible ${i}`)).id);
	for (let i = 0; i < 150; i += 1) await mk(schedAuthor, `profile scheduled ${i}`, { scheduledAt: future });

	await mk(outsider, 'outsider groupB post', { groupId: gB.id });
	for (let i = 0; i < 3; i += 1) await mk(plain, `hash post ${i} #zzhash101`);

	const sm = new SessionManager({ dbAdapter: db });
	const token = (await sm.createSession(viewer.id, {})).token;
	return {
		viewer, plain, schedAuthor, gA, root, quoted, reposted, token,
		groupVisible: [...groupVisible, ...announceVisible],
		announceVisible,
		searchVisible: groupVisible.slice(0, 20),
		mediaVisible, likeVisible, replyVisible, quoteVisible,
		repostVisibleUserIds, profileVisible,
	};
}

const newestFirst = (ids, limit) => [...ids].reverse().slice(0, limit);

test('151: グループ投稿一覧は見えない投稿の窓を辿らず1回の取得で済む', async (t) => {
	const db = new InMemoryAdapter();
	const counts = countCalls(db, ['getGroupPostIds']);
	const fx = await buildFixture(db);
	const { server, base } = await listen(mount(db));
	t.after(() => server.close());
	const res = await call(base, 'GET', `/groups/${fx.gA.id}/posts?limit=5`, fx.token);
	assert.equal(res.status, 200);
	assert.deepEqual(res.body.posts.map((p) => p.id), newestFirst(fx.groupVisible, 5));
	assert.equal(counts.getGroupPostIds, 1);
});

test('151: グループ投稿一覧 oldest は見える投稿を古い順に1回の取得で返す', async (t) => {
	const db = new InMemoryAdapter();
	const counts = countCalls(db, ['getGroupPostIds']);
	const fx = await buildFixture(db);
	const { server, base } = await listen(mount(db));
	t.after(() => server.close());
	const res = await call(base, 'GET', `/groups/${fx.gA.id}/posts?limit=5&mode=all&order=oldest`, fx.token);
	assert.equal(res.status, 200);
	assert.deepEqual(res.body.posts.map((p) => p.id), fx.groupVisible.slice(0, 5));
	assert.equal(counts.getGroupPostIds, 1);
});

test('151: グループアナウンス一覧は見えない投稿の窓を辿らず1回の取得で済む', async (t) => {
	const db = new InMemoryAdapter();
	const counts = countCalls(db, ['getGroupAnnouncementPostIds']);
	const fx = await buildFixture(db);
	const { server, base } = await listen(mount(db));
	t.after(() => server.close());
	const res = await call(base, 'GET', `/groups/${fx.gA.id}/posts?limit=5&mode=announcements`, fx.token);
	assert.equal(res.status, 200);
	assert.deepEqual(res.body.posts.map((p) => p.id), newestFirst(fx.announceVisible, 5));
	assert.equal(counts.getGroupAnnouncementPostIds, 1);
});

test('193: グループ投稿一覧おすすめモードは可視投稿だけを初回から欠けずに辿れる', async (t) => {
	const db = new InMemoryAdapter();
	const counts = countCalls(db, ['getGroupPostIds']);
	const fx = await buildFixture(db);
	const { server, base } = await listen(mount(db));
	t.after(() => server.close());
	const eligible = new Set(fx.groupVisible);
	const seen = new Set();
	const limit = 5;
	let cursor = null;
	let page = 0;
	while (seen.size < eligible.size) {
		const path = `/groups/${fx.gA.id}/posts?mode=recommended&limit=${limit}`
			+ (cursor ? `&cursor=${encodeURIComponent(cursor)}` : '');
		const res = await call(base, 'GET', path, fx.token);
		assert.equal(res.status, 200);
		if (page++ === 0) assert.equal(counts.getGroupPostIds, 1);
		assert.equal(res.body.posts.length, Math.min(limit, eligible.size - seen.size));
		for (const post of res.body.posts) {
			assert.equal(post.group.id, fx.gA.id);
			assert.ok(eligible.has(post.id), `対象外の投稿: ${post.id}`);
			assert.ok(!seen.has(post.id), `重複した投稿: ${post.id}`);
			seen.add(post.id);
		}
		assert.equal(res.body.has_next, seen.size < eligible.size);
		if (res.body.has_next) {
			assert.ok(res.body.next_cursor);
			assert.notEqual(res.body.next_cursor, cursor);
			cursor = res.body.next_cursor;
		} else {
			assert.equal(res.body.next_cursor, null);
		}
	}
	assert.deepEqual(seen, eligible);
});

test('150: グループ投稿の検索マージは見えない投稿の窓を辿らず1回の取得で済む', async (t) => {
	const db = new InMemoryAdapter();
	const counts = countCalls(db, ['searchGroupPostIds']);
	const fx = await buildFixture(db);
	const { server, base } = await listen(mount(db));
	t.after(() => server.close());
	const res = await call(base, 'GET', '/posts/search?q=zzsearchword&limit=5', fx.token);
	assert.equal(res.status, 200);
	assert.deepEqual(res.body.posts.map((p) => p.id), newestFirst(fx.searchVisible, 5));
	assert.equal(counts.searchGroupPostIds, 1);
});

test('181: メディア一覧は予約投稿の窓を辿らず1回の取得で済む', async (t) => {
	const db = new InMemoryAdapter();
	const counts = countCalls(db, ['getMediaPosts']);
	const fx = await buildFixture(db);
	const { server, base } = await listen(mount(db));
	t.after(() => server.close());
	const res = await call(base, 'GET', `/users/${fx.schedAuthor.id}/media?limit=5`, fx.token);
	assert.equal(res.status, 200);
	assert.deepEqual(res.body.media_items.map((m) => m.post_id), newestFirst(fx.mediaVisible, 5));
	assert.equal(counts.getMediaPosts, 1);
});

test('182: いいね一覧は見えない投稿の窓を辿らず1回の取得で済む', async (t) => {
	const db = new InMemoryAdapter();
	const counts = countCalls(db, ['orderedSearchWindow']);
	const fx = await buildFixture(db);
	const { server, base } = await listen(mount(db));
	t.after(() => server.close());
	const res = await call(base, 'GET', `/users/${fx.plain.id}/likes?limit=5`, fx.token);
	assert.equal(res.status, 200);
	assert.deepEqual(res.body.posts.map((p) => p.id), newestFirst(fx.likeVisible, 5));
	assert.equal(counts.orderedSearchWindow, 1);
});

test('182: スター一覧は見えない投稿の窓を辿らず1回の取得で済む', async (t) => {
	const db = new InMemoryAdapter();
	const counts = countCalls(db, ['orderedSearchWindow']);
	const fx = await buildFixture(db);
	const { server, base } = await listen(mount(db));
	t.after(() => server.close());
	const res = await call(base, 'GET', `/users/${fx.plain.id}/stars?limit=5`, fx.token);
	assert.equal(res.status, 200);
	assert.deepEqual(res.body.posts.map((p) => p.id), newestFirst(fx.likeVisible, 5));
	assert.equal(counts.orderedSearchWindow, 1);
});

test('183: 返信一覧は見えない返信の窓を辿らず1回の取得で済む', async (t) => {
	const db = new InMemoryAdapter();
	const counts = countCalls(db, ['getReplyPostIds']);
	const fx = await buildFixture(db);
	const { server, base } = await listen(mount(db));
	t.after(() => server.close());
	for (const order of ['', '&order=popular']) {
		counts.getReplyPostIds = 0;
		const res = await call(base, 'GET', `/posts/${fx.root.id}/replies?limit=5${order}`, fx.token);
		assert.equal(res.status, 200);
		assert.deepEqual(res.body.replies.map((p) => p.id), newestFirst(fx.replyVisible, 5));
		assert.equal(counts.getReplyPostIds, 1);
	}
});

test('184: 引用一覧は見えない引用の窓を辿らず1回の取得で済む', async (t) => {
	const db = new InMemoryAdapter();
	const counts = countCalls(db, ['getQuotesOfPost']);
	const fx = await buildFixture(db);
	const { server, base } = await listen(mount(db));
	t.after(() => server.close());
	const res = await call(base, 'GET', `/posts/${fx.quoted.id}/quotes?limit=5`, fx.token);
	assert.equal(res.status, 200);
	assert.equal(res.body.quotes.length, 5);
	assert.deepEqual([...res.body.quotes.map((p) => p.id)].sort((a, b) => a - b), [...fx.quoteVisible].sort((a, b) => a - b));
	assert.equal(counts.getQuotesOfPost, 1);
});

test('192: リポスト一覧は見えないリポストの窓を辿らず1回の取得で済む', async (t) => {
	const db = new InMemoryAdapter();
	const counts = countCalls(db, ['getRepostsOfPost']);
	const fx = await buildFixture(db);
	const { server, base } = await listen(mount(db));
	t.after(() => server.close());
	const res = await call(base, 'GET', `/posts/${fx.reposted.id}/reposts?limit=5`, fx.token);
	assert.equal(res.status, 200);
	assert.equal(res.body.reposts.length, 5);
	assert.deepEqual([...res.body.reposts.map((u) => Number(u.id))].sort((a, b) => a - b), [...fx.repostVisibleUserIds].sort((a, b) => a - b));
	assert.equal(counts.getRepostsOfPost, 1);
});

test('194: プロフィール投稿一覧は予約投稿の窓を辿らず1回の取得で済む', async (t) => {
	const db = new InMemoryAdapter();
	const counts = countCalls(db, ['getProfilePostIds']);
	const fx = await buildFixture(db);
	const { server, base } = await listen(mount(db));
	t.after(() => server.close());
	const res = await call(base, 'GET', `/users/${fx.schedAuthor.id}/posts?limit=20`, fx.token);
	assert.equal(res.status, 200);
	assert.deepEqual(res.body.posts.map((p) => p.id), newestFirst(fx.profileVisible, 20));
	assert.equal(counts.getProfilePostIds, 1);
});

test('159: profile モードのページは予約投稿を除いて最初のページから見える投稿を返す', async (t) => {
	const db = new InMemoryAdapter();
	const counts = countCalls(db, ['getProfilePostIds']);
	const fx = await buildFixture(db);
	const { server, base } = await listen(mount(db));
	t.after(() => server.close());
	const res = await call(base, 'GET', `/posts/page?mode=profile&user_id=${fx.schedAuthor.id}&limit=20`, fx.token);
	assert.equal(res.status, 200);
	assert.deepEqual(res.body.posts.map((p) => p.id), newestFirst(fx.profileVisible, 20));
	assert.equal(counts.getProfilePostIds, 1);
});

test('152: ゲストのハッシュタグ検索は2回目をキャッシュから返す', async (t) => {
	const db = new InMemoryAdapter();
	const counts = countCalls(db, ['searchHashtags']);
	await buildFixture(db);
	const { server, base } = await listen(mount(db));
	t.after(() => server.close());
	const r1 = await call(base, 'GET', '/posts/hashtags/search?q=%23zzhash101&limit=10');
	const r2 = await call(base, 'GET', '/posts/hashtags/search?q=%23zzhash101&limit=10');
	assert.equal(r1.status, 200);
	assert.equal(r2.status, 200);
	assert.deepEqual(r1.body, r2.body);
	assert.equal(r1.body.hashtags.length, 1);
	assert.equal(counts.searchHashtags, 1);
});

test('157: 削除待ちの予約投稿は発行スイープで公開されない', async (t) => {
	const db = new InMemoryAdapter();
	const author = await db.createUser({ name: 'sched157' });
	const post = await db.createPost({
		userId: author.id, content: 'scheduled 157',
		createdAt: new Date().toISOString(), scheduledAt: new Date(Date.now() + 300).toISOString(),
	});
	const queue = new PostActionQueue({ concurrency: 5 });
	let release;
	const gate = new Promise((r) => { release = r; });
	for (let i = 0; i < 5; i += 1) queue.enqueue('blocker', async () => { await gate; return { ok: true }; });
	await sleep(50);
	const ctx = {
		db, storage: undefined, realtime: undefined, autoModerationService: undefined,
		authRequest: { user: { id: author.id }, headers: {} },
	};
	let deleteDone = false;
	queue.enqueue('delete', async () => {
		await processDeletePostAction(ctx, { postId: post.id, userId: author.id });
		deleteDone = true;
	}, null, { postId: post.id });
	await sleep(400);
	const publisher = startScheduledPostPublisher(db, undefined, { intervalMs: 60000, autoStart: false, postActionQueue: queue });
	await publisher.run();
	const afterPublish = await db.getPostById(post.id);
	assert.ok(afterPublish);
	assert.notEqual(afterPublish.scheduledAt, null);
	release();
	for (let i = 0; i < 50 && !deleteDone; i += 1) await sleep(100);
	assert.equal(deleteDone, true);
	assert.equal(await db.getPostById(post.id), null);
	queue.stop();
});

test('158: since_id 絞りは直列化の前に効き、それ以降の投稿だけが返る', async (t) => {
	const db = new InMemoryAdapter();
	const fx = await buildFixture(db);
	const author = await db.createUser({ name: 'since158' });
	const ids = [];
	for (let i = 0; i < 30; i += 1) ids.push(Number((await db.createPost({ userId: author.id, content: `since post ${i}` })).id));
	const { server, base } = await listen(mount(db));
	t.after(() => server.close());
	const res = await call(base, 'GET', `/posts/?since_id=${ids[14]}&limit=30`, fx.token);
	assert.equal(res.status, 200);
	assert.equal(res.body.posts.length, 15);
	assert.deepEqual(res.body.posts.map((p) => p.id), ids.slice(15).reverse());
});

test('153: 未読数は宛先ごとに数え直さず1回の取得で済む', async () => {
	const db = new InMemoryAdapter();
	const a = await db.createUser({ name: 'a153' });
	const b = await db.createUser({ name: 'b153' });
	const c = await db.createUser({ name: 'c153' });
	const sender = await db.createUser({ name: 'sender153' });
	await db.createNotification({ userId: a.id, type: 'like', fromUserId: sender.id, target: { kind: 'post', id: 1 } });
	await db.createNotification({ userId: a.id, type: 'like', fromUserId: sender.id, target: { kind: 'post', id: 2 } });
	await db.createNotification({ userId: b.id, type: 'like', fromUserId: sender.id, target: { kind: 'post', id: 1 } });
	const counts = await db.getUnreadNotificationCounts([a.id, b.id, c.id]);
	assert.equal(counts.get(Number(a.id)), await db.getUnreadNotificationCount(a.id));
	assert.equal(counts.get(Number(a.id)), 2);
	assert.equal(counts.get(Number(b.id)), 1);
	assert.equal(counts.get(Number(c.id)), 0);
});

test('155: 投稿購読者は求める mode だけを返す', async () => {
	const db = new InMemoryAdapter();
	const author = await db.createUser({ name: 'author155' });
	const all = await db.createUser({ name: 'sub-all155', settings: { user_notifications: { [author.id]: 'all' } } });
	const important = await db.createUser({ name: 'sub-important155', settings: { user_notifications: { [author.id]: 'important' } } });
	const media = await db.createUser({ name: 'sub-media155', settings: { user_notifications: { [author.id]: 'media' } } });
	const plain = await db.createUser({ name: 'sub-none155' });
	assert.deepEqual(
		(await db.getUserPostSubscribers(author.id, { modes: ['all'] })).map((s) => s.userId),
		[Number(all.id)],
	);
	assert.deepEqual(
		(await db.getUserPostSubscribers(author.id, { modes: ['all', 'important'] })).map((s) => s.userId).sort((x, y) => x - y),
		[Number(all.id), Number(important.id)].sort((x, y) => x - y),
	);
	assert.deepEqual(
		(await db.getUserPostSubscribers(author.id, { modes: ['media'] })).map((s) => s.userId),
		[Number(media.id)],
	);
	assert.equal((await db.getUserPostSubscribers(author.id)).length, 3);
	assert.equal((await db.getUserPostSubscribers(author.id, { modes: ['all', 'important', 'media'] })).length, 3);
});

test('154: グループアナウンス通知はページ単位で全員に届く', async () => {
	const db = new InMemoryAdapter();
	const author = await db.createUser({ name: 'author154' });
	const group = await db.createGroup({ id: '123e4567-e89b-42d3-a456-426614174002', ownerId: author.id, name: 'g154', visibility: 'open' });
	const members = [author];
	for (let i = 0; i < 249; i += 1) {
		const u = await db.createUser({ name: `member154-${i}` });
		members.push(u);
		await db.createGroupMembership({ groupId: group.id, userId: u.id, status: 'active' });
	}
	await db.createGroupMembership({ groupId: group.id, userId: author.id, status: 'active' });
	const pages = [];
	const origGetMemberships = db.getGroupMemberships.bind(db);
	db.getGroupMemberships = async (...args) => {
		const page = await origGetMemberships(...args);
		pages.push(page.length);
		return page;
	};
	const ctx = {
		db, storage: undefined, realtime: undefined, autoModerationService: undefined,
		authRequest: { user: { id: author.id }, headers: {} },
	};
	const post = await processCreatePostAction(ctx, { content: 'announce 154', groupId: group.id, groupAnnouncement: true });
	// アナウンス通知はバックグラウンドで配信されるため、到着を待つ。
	const firstMember = members[1];
	for (let i = 0; i < 50; i += 1) {
		const notes = await db.getNotifications(firstMember.id, 50);
		if (notes.some((n) => n.type === 'group_announcement' && Number(n.target?.id) === Number(post.id))) break;
		await sleep(100);
	}
	for (const u of members.slice(1)) {
		const notes = await db.getNotifications(u.id, 50);
		const mine = notes.filter((n) => n.type === 'group_announcement' && Number(n.target?.id) === Number(post.id));
		assert.equal(mine.length, 1, `member ${u.id} should get exactly one announcement`);
	}
	assert.ok(pages.length >= 2, `expected paging, got ${JSON.stringify(pages)}`);
});

test('156+160: 離脱はストリーム見直しを待ってから応答し、スペースのグループ資格を無効化する', async (t) => {
	const db = new InMemoryAdapter();
	const owner = await db.createUser({ name: 'owner156' });
	const member = await db.createUser({ name: 'member156' });
	const group = await db.createGroup({ id: '123e4567-e89b-42d3-a456-426614174003', ownerId: owner.id, name: 'g156', visibility: 'open' });
	await db.createGroupMembership({ groupId: group.id, userId: owner.id, status: 'active' });
	await db.createGroupMembership({ groupId: group.id, userId: member.id, status: 'active' });
	let streamDone = false;
	const realtime = {
		async revalidateGroupStreamSubscriptions() { await sleep(80); streamDone = true; return 1; },
		revalidateGroupPostSubscriptions() { return 0; },
	};
	const invalidated = [];
	const app = express();
	app.use(express.json());
	app.locals.dbAdapter = db;
	app.locals.realtime = realtime;
	app.locals.invalidateRealtimeMembershipByPrefix = (prefix) => { invalidated.push(prefix); };
	app.use('/groups', require('./groups'));
	const { server, base } = await listen(app);
	t.after(() => server.close());
	const session = await new SessionManager({ dbAdapter: db }).createSession(member.id, {});
	const res = await call(base, 'POST', `/groups/${group.id}/leave`, session.token, {});
	assert.equal(res.status, 200);
	assert.equal(streamDone, true);
	assert.ok(invalidated.includes('space-group-member:'));
});
