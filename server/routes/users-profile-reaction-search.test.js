'use strict';
process.env.NYAITTER_RATE_LIMIT_PROFILE_UPDATE_MAX = '400';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { randomUUID, createHash } = require('node:crypto');
const { encodeOpaqueCursor } = require('../utils/signedCursor');
const { ngWordsCacheKey } = require('../utils/postVisibility');
const { Pool } = require('pg');
const D1Adapter = require('../adapters/database/d1/D1Adapter');

const usersRouter = require('./users');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const PostgresAdapter = require('../adapters/database/postgres/PostgresAdapter');
const SessionManager = require('../services/auth/SessionManager');
const NyaitterAuthManager = require('../services/auth/NyaitterAuthManager');

async function fixture(t) {
	const db = new InMemoryAdapter();
	let nextUserId = 1;
	t.mock.method(db, '_allocateUserId', () => nextUserId++);
	const owner = await db.createUser({ name: 'Owner', settings: { show_like: true, show_star: true } });
	const author = await db.createUser({ name: 'Author' });
	const viewer = await db.createUser({ name: 'Viewer' });
	const outsider = await db.createUser({ name: 'Outsider', settings: { show_like: true, show_star: true } });
	const session = new SessionManager({ dbAdapter: db });
	const viewerToken = (await session.createSession(viewer.id, {})).token;
	const alternateToken = (await session.createSession(outsider.id, {})).token;
	const app = express(); app.locals.dbAdapter = db; app.use('/users', usersRouter);
	const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
	t.after(() => server.close());
	async function read(section, params, id = owner.id, token = viewerToken) {
		const url = new URL(`/users/${id}/${section}`, `http://127.0.0.1:${server.address().port}`);
		url.search = new URLSearchParams(params);
		const res = await fetch(url, { headers: token ? { Authorization: 'Bearer ' + token } : {} });
		const body = await res.json();
		return { status: res.status, body, ids: (body.posts || []).map(post => Number(post.id)), cache: res.headers.get('cache-control') };
	}
	const add = (id, content, extra = {}) => db.createPost({
		id, userId: author.id, content, createdAt: new Date(Date.UTC(2025, 4, id % 8 + 1)).toISOString(), ...extra,
	});
	return { db, owner, author, viewer, outsider, alternateToken, add, read };
}

test('profile reaction search uses the owner and selected reaction; matches and visibility precede pagination', async t => {
	const { db, owner, author, viewer, outsider, alternateToken, add, read } = await fixture(t);
	await add(2, '猫 MoOn'); await add(8, '猫 moon'); await add(16, '無関係');
	await add(4, '猫 / Moon'); await add(21, '猫 moon by another owner');
	for (const id of [2, 8, 16]) await db.toggleLike(owner.id, id);
	for (const id of [2, 4]) await db.toggleStar(owner.id, id);
	await db.toggleLike(viewer.id, 21);
	await db.toggleLike(outsider.id, 21);
	db.likes.set(owner.id + ':2', '2026-02-04T00:00:00.000Z');
	db.likes.set(owner.id + ':8', '2026-02-03T00:00:00.000Z');
	db.likes.set(owner.id + ':16', '2026-02-05T00:00:00.000Z');
	const list = t.mock.method(db, 'getLikeIds');
	const starList = t.mock.method(db, 'getStarIds');
	const first = await read('likes', { q: '猫 MOON', limit: '1' });
	assert.equal(first.status, 200);
	assert.equal(first.cache, 'private, no-store');
	assert.deepEqual(first.ids, [2]); assert.ok(first.body.has_more && first.body.next_cursor);
	const second = await read('likes', { q: '猫 MOON', limit: '1', cursor: first.body.next_cursor });
	assert.deepEqual(second.ids, [8]); assert.equal(second.body.next_cursor, null); assert.equal(second.body.has_more, false);
	assert.deepEqual((await read('likes', { q: '猫 MOON', limit: '1', offset: 1 })).ids, [8]);
	assert.deepEqual((await read('stars', { q: `from:#${author.id} "猫 / Moon"` })).ids, [4]);
	assert.deepEqual((await read('stars', { q: 'UNMATCHED OR "猫 / Moon"' })).ids, [4]);
	assert.deepEqual((await read('likes', { q: '存在しない' })).body, { posts: [], has_more: false, next_cursor: null });
	assert.equal(list.mock.callCount(), 0);
	assert.equal(starList.mock.callCount(), 0);
	assert.equal((await read('likes', { q: '猫', cursor: first.body.next_cursor })).status, 400);
	assert.equal((await read('stars', { q: '猫 MOON', cursor: first.body.next_cursor })).status, 400);
	assert.equal((await read('likes', { q: '猫 MOON', cursor: first.body.next_cursor }, outsider.id)).status, 400);
	assert.equal((await read('likes', { q: '猫 MOON', cursor: first.body.next_cursor }, owner.id, alternateToken)).status, 400);
	assert.equal((await read('likes', { q: '"開いたまま' })).status, 400);
	const noSearch = await read('likes', { limit: 3 });
	assert.ok(noSearch.ids.includes(16)); assert.equal(noSearch.body.next_cursor, null);
	assert.equal(list.mock.callCount(), 0);
});

test('profile reaction search applies private, locked, block and member-only visibility just like the list', async t => {
	const { db, owner, author, viewer, add, read } = await fixture(t);
	const group = await db.createGroup({ id: randomUUID(), ownerId: author.id, name: 'group', visibility: 'private' });
	await db.createGroupMembership({ groupId: group.id, userId: viewer.id, status: 'active' });
	const locked = await db.createUser({ name: 'locked', settings: { lock: true } });
	const blocked = await db.createUser({ name: 'blocked' });
	await add(1, '対象 は公開'); await add(2, '対象 はグループ', { groupId: group.id });
	await add(3, '対象 は非公開', { userId: locked.id }); await add(4, '対象 はブロック', { userId: blocked.id });
	await add(5, '対象 は予約', { scheduledAt: '2099-10-01' });
	for (const post of [1,2,3,4,5]) await db.toggleLike(owner.id, post);
	await db.toggleMute(viewer.id, author.id);
	await db.toggleBlock(viewer.id, blocked.id);
	assert.deepEqual((await read('likes', { q:'対象' })).ids.sort(), [1,2]); // Group member and muted author are still eligible.
	assert.deepEqual((await read('likes', {}, owner.id)).ids.sort(), [1,2]);
	assert.deepEqual((await read('likes', { q:'対象' }, owner.id, null)).ids.sort(), [1,4]); // Guest sees neither group nor locked/scheduled.
	await db.createGroupMembership({ groupId: group.id, userId: viewer.id, status: 'left' });
	assert.deepEqual((await read('likes', { q:'対象' })).ids, [1]);
	const window = t.mock.method(db, 'orderedSearchWindow');
	await db.updateUserProfile(owner.id, { settings: { show_like: false } });
	assert.equal((await read('likes', { q:'対象' })).status, 403); assert.equal(window.mock.callCount(), 0);
	await db.updateUserProfile(owner.id, { settings: { show_like: true, lock: true } });
	assert.equal((await read('likes', { q:'対象' })).status, 403); assert.equal(window.mock.callCount(), 0);
	await db.toggleFollow(viewer.id, owner.id);
	assert.equal((await read('likes', { q:'対象' })).status, 200);
	await db.toggleBlock(owner.id, viewer.id);
	assert.equal((await read('likes', { q:'対象' })).status, 403);
	await db.toggleBlock(owner.id, viewer.id); await db.toggleBlock(viewer.id, owner.id);
	assert.equal((await read('likes', { q:'対象' })).status, 403);
});

test('search preserves app scope for private owner lists and does not fall back on missing search support', async t => {
	const { db, owner, add, read } = await fixture(t);
	await add(1, 'test');
	await db.toggleStar(owner.id, 1);
	await db.updateUserProfile(owner.id, { settings: { show_star: false } });
	const auth = new NyaitterAuthManager({ dbAdapter: db });
	async function appToken(scopes) {
		const id = randomUUID();
		const request = await auth.createAuthorizationRequest({
			app_id: id, api_token: id, name: 'fixture', redirect_uri: 'https://example.test/callback', scopes,
		}, null);
		const approved = await auth.approveAuthorization(request.request_id, owner.id, scopes);
		return (await auth.exchangeCodeForToken({ app_id: id, api_token: id, code: approved.code }, db)).access_token;
	}
	const limited = await appToken(['profile:read', 'continuous_access']);
	const permitted = await appToken(['profile:read', 'users:read', 'continuous_access']);
	const no = await read('stars', { q:'test' }, owner.id, limited);
	assert.equal(no.status, 403); assert.equal(no.body.visibility, 'private');
	assert.equal((await read('stars', {}, owner.id, limited)).status, 403);
	assert.deepEqual((await read('stars', { q:'test' }, owner.id, permitted)).ids, [1]);
	assert.deepEqual((await read('stars', {}, owner.id, permitted)).ids, [1]);
	const list = t.mock.method(db, 'getStarIds');
	db.orderedSearchWindow = async () => ({ points: [], more: true });
	const stalled = await read('stars', { q:'test' }, owner.id, permitted);
	assert.equal(stalled.status, 503); assert.equal(list.mock.callCount(), 0);
	db.orderedSearchWindow = undefined;
	assert.equal((await read('stars', { q:'test' }, owner.id, permitted)).status, 503);
	assert.equal(list.mock.callCount(), 0);
});

const pgURL = process.env.PROFILE_REACTION_SEARCH_TEST_PG_URL;
test('PostgreSQL: search scope and text are selected before LIMIT; cursor handles ties and undated reactions', { skip:!pgURL }, async t => {
	const pool = new Pool({ connectionString: pgURL, max: 1 });
	const conn = await pool.connect();
	t.after(async () => { await conn.query('ROLLBACK'); conn.release(); await pool.end(); });
	await conn.query(`BEGIN;
		CREATE TEMP TABLE users(id INTEGER PRIMARY KEY, settings jsonb, "block" jsonb);
		CREATE TEMP TABLE follows(follower_id INT, following_id INT);
		CREATE TEMP TABLE group_memberships(group_id TEXT, user_id INT, status TEXT);
		CREATE TEMP TABLE posts(id INTEGER PRIMARY KEY, user_id INT, created_at timestamptz, content TEXT, tags jsonb,
			view_content TEXT, tags_search_text TEXT, group_id TEXT, scheduled_at timestamptz, lock BOOLEAN, reply_to INT);
		CREATE TEMP TABLE likes(user_id INT,post_id INT,created_at timestamptz,PRIMARY KEY(user_id,post_id));
		CREATE TEMP TABLE stars(LIKE likes INCLUDING ALL);
		CREATE INDEX ON likes(user_id,created_at DESC,post_id);
		INSERT INTO users VALUES(1,'{}','[]'),(2,'{}','[]'),(3,'{"lock":true}','[]'),(4,'{}','[1]');
		INSERT INTO group_memberships VALUES('group',1,'active');
		INSERT INTO posts VALUES
		 (1,2,'2026-01-07','猫 Moon','[]','猫 Moon','',NULL,NULL,FALSE,NULL),
		 (2,2,'2026-01-06','猫 Moon','[]','猫 Moon','',NULL,NULL,FALSE,NULL),
		 (3,2,'2026-01-05','猫 Moon','[]','猫 Moon','','group',NULL,FALSE,NULL),
		 (4,3,'2026-01-04','猫 Moon','[]','猫 Moon','',NULL,NULL,FALSE,NULL),
		 (5,4,'2026-01-03','猫 Moon','[]','猫 Moon','',NULL,NULL,FALSE,NULL),
		 (6,2,'2026-01-02','猫 Moon','[]','猫 Moon','',NULL,NULL,FALSE,NULL),
		 (7,2,'2026-01-01','猫 Moon','[]','猫 Moon','',NULL,NULL,FALSE,NULL);
		INSERT INTO posts SELECT n,2,NOW(),'noise','[]','noise','',NULL,NULL,FALSE,NULL FROM generate_series(20,2019) n;
		INSERT INTO likes SELECT 9,id,NOW() FROM posts WHERE id>=20;
		INSERT INTO likes VALUES (9,1,NULL),(9,2,NULL),(9,3,'2026-02-04'),(9,4,NOW()),(9,5,NOW()),(1,6,NOW()),(8,7,NOW());
		INSERT INTO stars VALUES (9,7,NOW());
		ALTER TABLE posts
			ADD COLUMN view_content_lower TEXT GENERATED ALWAYS AS (lower(view_content)) STORED,
			ADD COLUMN tags_search_text_lower TEXT GENERATED ALWAYS AS (lower(tags_search_text)) STORED;`);
	const db = new PostgresAdapter({ connectionString: pgURL }); db.pool = conn;
	const opts = { viewerId: 1, query: '猫 moon', phase: 'direct', limit:1, profileReaction:{ ownerId: 9, section:'likes' } };
	const a = await db.orderedSearchWindow(opts);
	assert.deepEqual(a.points.map(x=>x.id), [3]); assert.equal(a.more,true);
	const b = await db.orderedSearchWindow({ ...opts, after:a.points[0] });
	assert.deepEqual(b.points, [{id:1,at:null,match:true}]); assert.equal(b.more,true);
	const c = await db.orderedSearchWindow({ ...opts, after:b.points[0] });
	assert.deepEqual(c.points,[{id:2,at:null,match:true}]); assert.equal(c.more,false);
	const other = await db.orderedSearchWindow({ ...opts, profileReaction:{ownerId:9,section:'stars'} });
	assert.deepEqual(other.points.map(x=>x.id),[7]); assert.equal(other.more,false);
	assert.deepEqual(await db.orderedSearchWindow({ ...opts, query:'no such term' }),{points:[],more:false});
});

test('large undated reaction archives progress beyond 5,000 visible posts', { timeout: 90000 }, async t => {
	const { db, owner, add, read } = await fixture(t);
	const ids = [];
	for (let id = 1; id <= 5200; id++) {
		await add(id, 'archive');
		ids.push(id);
		db.likes.set(owner.id + ':' + id, null);
		db.stars.set(owner.id + ':' + id, null);
	}
	db.likedPostIdsByUser.set(owner.id, new Set(ids));
	db.starredPostIdsByUser.set(owner.id, new Set(ids));
	// Existing public offset contract counts visibility-filtered posts.
	const start = performance.now();
	const likes = await read('likes', { limit: 5, offset: 5000 });
	console.log('# isolated deep offset ms', Math.round(performance.now() - start), 'rows', likes.ids.length, 'has_more', likes.body.has_more);
	assert.equal(likes.status, 200);
	assert.deepEqual(likes.ids, [5001, 5002, 5003, 5004, 5005]);
	assert.equal(likes.body.has_more, true);
	assert.ok(likes.body.next_cursor);
	const next = await read('likes', { limit: 5, cursor: likes.body.next_cursor });
	assert.deepEqual(next.ids, [5006, 5007, 5008, 5009, 5010]);
	assert.equal((await read('stars', { limit: 5, cursor: likes.body.next_cursor })).status, 400);
	assert.deepEqual((await read('likes', { offset: 90000, limit: 5 })).body, { posts: [], has_more: false, next_cursor: null });
	const stars = await read('stars', { limit: 5, offset: 5198 });
	assert.deepEqual(stars.ids, [5199, 5200]);
	assert.equal(stars.body.has_more, false);
});


test('normal and search reactions share dated-first order, cursor scope and final visibility checks', async t => {
	const { db, owner, viewer, alternateToken, add, read } = await fixture(t);
	const blocked = await db.createUser({ name: 'Blocked' });
	const lock = await db.createUser({ name: 'Locked', settings: { lock: true } });
	await add(1,'fixture'); await add(2,'fixture'); await add(3,'fixture');
	await add(4,'fixture'); await add(5,'fixture',{userId:blocked.id});
	await add(6,'fixture',{userId:lock.id}); await add(7,'fixture');
	await add(8,'fixture',{visibilityTargets:[5]});
	await add(9,'fixture',{visibility:'followers'});
	const times = new Map([[1,null],[2,'2026-01-01T00:00:00.000Z'],[3,'2026-01-01T00:00:00.000Z'],
		[4,'2026-01-02T00:00:00.000Z'],[5,'2026-01-03T00:00:00.000Z'],[6,'2026-01-04T00:00:00.000Z'],[7,null],
		[8,'2026-01-05T00:00:00.000Z'],[9,'2026-01-06T00:00:00.000Z']]);
	for (const [id,time] of times) {
		await db.toggleLike(owner.id,id);
		await db.toggleStar(owner.id,id);
		db.likes.set(owner.id+':'+id,time); db.stars.set(owner.id+':'+id,time);
	}
	await db.toggleBlock(viewer.id,blocked.id);
	for (const section of ['likes','stars']) {
		const first = await read(section,{limit:2}); assert.deepEqual(first.ids,[4,2]); assert.ok(first.body.next_cursor);
		const second = await read(section,{limit:2,cursor:first.body.next_cursor}); assert.deepEqual(second.ids,[3,1]); assert.ok(second.body.next_cursor);
		const third = await read(section,{limit:2,cursor:second.body.next_cursor}); assert.deepEqual(third.ids,[7]); assert.equal(third.body.next_cursor,null);
		assert.deepEqual((await read(section,{limit:7,q:'fixture'})).ids,[4,2,3,1,7]);
		assert.equal((await read(section,{limit:2,q:'fixture',cursor:first.body.next_cursor})).status,400);
		assert.equal((await read(section,{limit:2,cursor:first.body.next_cursor},owner.id,alternateToken)).status,400);
		assert.deepEqual((await read(section,{limit:2,offset:2})).ids,[3,1]);
		const oldIdentity=[viewer.id,'fixture','latest',undefined,undefined,ngWordsCacheKey(undefined),owner.id,section];
		const oldScope=createHash('sha256').update(JSON.stringify(oldIdentity)).digest('base64url');
		const previousCursor=encodeOpaqueCursor('spage1.',{scope:oldScope,phase:'direct',after:{id:2,at:times.get(2)},skip:0});
		assert.equal((await read(section,{limit:2,q:'fixture',cursor:previousCursor})).status,400);
	}
});


test('new server fails closed at the public profile route if a configured D1 Worker has the old order', async t => {
	const {db,owner,read} = await fixture(t);
	const worker = new D1Adapter({workerUrl:'https://worker.example.test',fetch:async()=>Response.json({
		points:[{id:99,at:null,match:true}],more:false,
	})});
	db.orderedSearchWindow=options=>worker.orderedSearchWindow(options);
	const list=t.mock.method(db,'getLikeIds');
	assert.equal((await read('likes', {}, owner.id)).status,503);
	assert.equal((await read('likes', {q:'fixture'}, owner.id)).status,503);
	assert.equal(list.mock.callCount(),0);
});

test('reaction pages reuse quoted posts loaded for visibility and recheck access on the next page', async t => {
	const { db, owner, viewer, add, read } = await fixture(t);
	const quotedAuthor = await db.createUser({ name: 'Quoted author' });
	const privateAuthor = await db.createUser({ name: 'Private author', settings: { lock: true } });
	await add(1, 'public original', { userId: quotedAuthor.id });
	await add(2, 'private original', { userId: privateAuthor.id });
	await add(3, 'matching quote', { repostTo: 1, visibilityTargets: [1] });
	await add(4, 'matching quote', { repostTo: 1, visibilityTargets: [1] });
	await add(5, 'matching quote', { repostTo: 2, visibilityTargets: [2] });
	for (const id of [3, 4, 5]) {
		await db.toggleLike(owner.id, id);
		db.likes.set(owner.id + ':' + id, new Date(Date.UTC(2026, 0, id)).toISOString());
	}
	const references = t.mock.method(db, 'getPostReferencesByIds');
	const posts = t.mock.method(db, 'getPostsByIds');
	for (const params of [{}, { q: 'matching' }]) {
		references.mock.resetCalls();
		posts.mock.resetCalls();
		const first = await read('likes', { ...params, limit: 1 });
		assert.equal(first.status, 200);
		assert.deepEqual(first.ids, [4]);
		assert.equal(Number(first.body.posts[0].reposted_post?.id), 1);
		assert.ok(first.body.next_cursor);
		assert.equal(posts.mock.calls.filter(call => call.arguments[0].includes(1)).length, 1);
		assert.equal(references.mock.callCount(), 0);

		const next = { ...params, limit: 1, cursor: first.body.next_cursor };
		const second = await read('likes', next);
		assert.deepEqual(second.ids, [3]);
		assert.equal(second.body.next_cursor, null);
		await db.toggleBlock(quotedAuthor.id, viewer.id);
		assert.deepEqual((await read('likes', next)).body, { posts: [], has_more: false, next_cursor: null });
		await db.toggleBlock(quotedAuthor.id, viewer.id);
	}
});
