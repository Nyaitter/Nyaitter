'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { randomUUID } = require('node:crypto');
const { Pool } = require('pg');
process.env.NYAITTER_RATE_LIMIT_PROFILE_UPDATE_MAX = '400';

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
	assert.ok(noSearch.ids.includes(16)); assert.ok(!('next_cursor' in noSearch.body));
	assert.ok(list.mock.callCount() > 0);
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
	assert.deepEqual((await read('stars', { q:'test' }, owner.id, permitted)).ids, [1]);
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
	assert.deepEqual(a.points, [{id:2,at:null,match:true}]); assert.equal(a.more,true);
	const b = await db.orderedSearchWindow({ ...opts, after:a.points[0] });
	assert.deepEqual(b.points, [{id:1,at:null,match:true}]); assert.equal(b.more,true);
	const c = await db.orderedSearchWindow({ ...opts, after:b.points[0] });
	assert.deepEqual(c.points.map(x=>x.id),[3]); assert.equal(c.more,false);
	const other = await db.orderedSearchWindow({ ...opts, profileReaction:{ownerId:9,section:'stars'} });
	assert.deepEqual(other.points.map(x=>x.id),[7]); assert.equal(other.more,false);
	assert.deepEqual(await db.orderedSearchWindow({ ...opts, query:'no such term' }),{points:[],more:false});
});
