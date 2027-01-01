'use strict';

process.env.NYAITTER_RATE_LIMIT_PROFILE_UPDATE_MAX = '400';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { randomUUID } = require('node:crypto');
const NyaitterAuthManager = require('../services/auth/NyaitterAuthManager');
const { Pool } = require('pg');

const router = require('./users');
const InMemory = require('../adapters/database/InMemoryAdapter');
const Postgres = require('../adapters/database/postgres/PostgresAdapter');
const D1 = require('../adapters/database/d1/D1Adapter');
const SessionManager = require('../services/auth/SessionManager');
const { requireSignedInForBrowsingGet } = require('../middleware/guestBrowsing');
const config = require('../config');

async function fixture(t) {
	const db = new InMemory();
	let serial = 20;
	db._allocateUserId = () => ++serial;
	const make = (name, data = {}) => db.createUser({ name, ...data });
	const owner = await make('Owner', { settings: { show_follow: true, show_follower: true } });
	const viewer = await make('Viewer');
	const a = await make('ＡＬＰＨＡ', { me: '猫 100%_!', auth_provider: 'nyaitter', external_id: '0002', scid:'unlisted-data' });
	await db.updateUserProfile(a.id, { handle_id: 'Cat' });
	const b = await make('Alpha two', { me: '猫' });
	const c = await make('noise');
	const d = await make('alpha incoming', { me: '猫' });
	const other = await make('alpha outsider', { me: '猫' });
	const link = async (from, to, day) => {
		await db.toggleFollow(from.id, to.id); db.follows.set(from.id + ':' + to.id, '2026-01-0' + day + 'T00:00:00.000Z');
	};
	await link(owner, c, 5); await link(owner, a, 4); await link(owner, b, 3);
	await link(b, owner, 5); await link(a, owner, 2); await link(d,owner,3); await link(other,viewer,5);
	const token = (await new SessionManager({ dbAdapter: db }).createSession(viewer.id, {})).token;
	const app = express(); app.locals.dbAdapter = db; app.use('/users', requireSignedInForBrowsingGet, router);
	const server = await new Promise((resolve,reject) => { const s = app.listen(0,'127.0.0.1',()=>resolve(s)); s.on('error',reject); });
	t.after(() => server.close());
	const read = async (section, params = {}, auth = token) => {
		const url = new URL('/users/' + owner.id + '/' + section,'http://127.0.0.1:' + server.address().port);
		url.search = new URLSearchParams(params);
		const res = await fetch(url,{ headers: auth ? { Authorization: 'Bearer ' + auth } : {} });
		const body = await res.json(); return { status:res.status, body, ids:body[section]?.map(u=>u.id), cache:res.headers.get('cache-control') };
	};
	return { db, owner, viewer, a, b, c, d, read };
}

test('three relationship routes search visible card fields before pagination; regular lists keep their shape', async t => {
	const { a,b,c,d,read } = await fixture(t);
	const q = '　猫　aLpHa ';
	for (const [section, expected] of [['following',[a,b]],['followers',[b,d,a]],['friends',[b,a]]]) {
		const page = await read(section,{ q,limit:1 });
		assert.equal(page.status,200); assert.equal(page.cache,'private, no-store'); assert.equal(page.body.search_applied,true);
		assert.deepEqual(page.ids,[expected[0].id]); assert.ok(page.body.has_more && page.body.next_cursor);
		const next = await read(section,{ q,cursor:page.body.next_cursor,limit:8 });
		assert.deepEqual(next.ids,expected.slice(1).map(x=>x.id)); assert.equal(next.body.has_more,false); assert.equal(next.body.next_cursor,null);
		assert.deepEqual((await read(section,{ q,offset:1 })).ids,next.ids);
		assert.deepEqual((await read(section,{ q:'NothingHere' })).body,{ [section]:[],has_more:false,next_cursor:null,search_applied:true });
	}
	for (const q of ['＠Ｃａｔ＃０００２','＃０００２','100%_!','cAt']) assert.deepEqual((await read('following',{q})).ids,[a.id]);
	assert.deepEqual((await read('following',{q:'unlisted-data'})).ids,[]);
	assert.deepEqual((await read('following',{q:'　 '})).ids,[c.id,a.id,b.id]);
	assert.ok(!('search_applied' in (await read('following',{})).body));
	assert.equal((await read('following',{q,cursor:'bad'})).status,400);
	assert.equal((await read('following',[['q','one'],['q','two']])).status,400);
});

test('guest gate, private/locked lists, blocks in both directions; never fetch candidates on denial', async t => {
	const { db,owner,viewer,read } = await fixture(t);
	assert.equal((await read('following',{q:'猫'},null)).status,200);
	const saved = config.server.guestBrowsingDisabled;
	try {
		config.server.guestBrowsingDisabled = true;
		// プロフィールの公開フォロー一覧は閲覧制限中もゲストが読める。
		assert.equal((await read('following',{q:'猫'},null)).status,200);
		assert.equal((await read('following',{q:'猫'})).status,200);
	} finally { config.server.guestBrowsingDisabled = saved; }
	const spy = t.mock.method(db,'_getFollowPage');
	await db.updateUserProfile(owner.id,{settings:{show_follow:true,show_follower:false}});
	for (const section of ['followers','friends']) {
		const miss = await read(section,{q:'猫'}); assert.equal(miss.status,403); assert.equal(miss.cache,'private, no-store');
	}
	await db.updateUserProfile(owner.id,{settings:{show_follow:true,show_follower:true,lock:true}});
	assert.equal((await read('following',{q:'猫'})).status,403); assert.equal(spy.mock.callCount(),0);
	await db.toggleFollow(viewer.id,owner.id); assert.equal((await read('following',{q:'猫'})).status,200);
	await db.toggleBlock(owner.id,viewer.id); assert.equal((await read('following',{q:'猫'})).status,403);
	await db.toggleBlock(owner.id,viewer.id); await db.toggleBlock(viewer.id,owner.id);
	assert.equal((await read('following',{q:'猫'})).status,403); assert.equal(spy.mock.callCount(),1);
});

test('D1 relationship lists use one fresh target lookup by handle', async t => {
	const user = { id: 42, handle_id: 'owner', settings: { show_follow: true, show_follower: true } };
	const requests = [];
	const db = new D1({
		workerUrl: 'https://d1.example.test',
		readCacheSeconds: 0,
		fetch: async (url) => {
			const { pathname } = new URL(url);
			requests.push(pathname);
			if (pathname === '/users/handle/owner' || pathname === '/users/42') return Response.json(user);
			if (pathname === '/users/43' || pathname === '/users/handle/missing') return Response.json(null);
			assert.match(pathname, /^\/users\/42\/(followers|following|friends)$/);
			return Response.json({ users: [], has_more: false, next_cursor: null });
		},
	});
	const app = express();
	app.locals.dbAdapter = db;
	app.use('/users', router);
	const server = await new Promise((resolve) => {
		const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
	});
	t.after(() => server.close());
	async function read(id, section) {
		const response = await fetch(`http://127.0.0.1:${server.address().port}/users/${id}/${section}`);
		return { status: response.status, body: await response.json() };
	}

	for (const section of ['followers', 'following', 'friends']) {
		requests.length = 0;
		const byHandle = await read('@owner', section);
		assert.equal(byHandle.status, 200);
		assert.deepEqual(requests, ['/users/handle/owner', `/users/42/${section}`]);
		requests.length = 0;
		assert.deepEqual(await read('42', section), byHandle);
		assert.deepEqual(requests, ['/users/42', `/users/42/${section}`]);
	}
	assert.equal((await read('missing', 'followers')).status, 400);
	assert.equal((await read('43', 'followers')).status, 404);

	db.readCacheSeconds = 60;
	assert.equal((await db.getUserByHandleId('owner')).settings.lock, undefined);
	user.settings.lock = true;
	requests.length = 0;
	assert.deepEqual(await read('@owner', 'followers'), {
		status: 403,
		body: { error: 'このプロフィール項目は非公開です', visibility: 'private', section: 'followers' },
	});
	assert.deepEqual(requests, ['/users/handle/owner']);
});

test('a limited app cannot search its owner’s private relationship list', async t => {
	const { db, owner, read, a, b } = await fixture(t);
	await db.updateUserProfile(owner.id,{settings:{show_follow:false,show_follower:false}});
	const auth = new NyaitterAuthManager({ dbAdapter: db });
	async function appToken(scopes) {
		const id = randomUUID();
		const request = await auth.createAuthorizationRequest({
			app_id:id, api_token:id, name:'fixture', redirect_uri:'https://example.test/callback', scopes,
		},null);
		const approved = await auth.approveAuthorization(request.request_id, owner.id, scopes);
		return (await auth.exchangeCodeForToken({app_id:id, api_token:id, code:approved.code},db)).access_token;
	}
	const limited = await appToken(['profile:read','continuous_access']);
	const allowed = await appToken(['profile:read','users:read','continuous_access']);
	for (const section of ['following','followers','friends']) {
		assert.equal((await read(section,{q:'猫'},limited)).status,403);
	}
	assert.deepEqual((await read('following',{q:'猫'},allowed)).ids,[a.id,b.id]);
});

test('search never returns an ordinary page from an adapter or a pre-search D1 worker', async t => {
	const { db,read } = await fixture(t);
	db.getFollowing = async () => ({users:[],has_more:false,next_cursor:null});
	assert.equal((await read('following',{q:'猫'})).status,503); assert.equal((await read('following',{})).status,200);
	const d1 = Object.create(D1.prototype); let calls = 0;
	d1._read = async () => { calls++; return {users:[],has_more:false,next_cursor:null}; };
	for (const fn of ['getFollowing','getFollowers','getFriends']) {
		await assert.rejects(d1[fn](1, 5, 0, {terms:['猫'],withNextCursor:true}), {statusCode:503});
	}
	assert.equal(calls,0);
});

const pgURL = process.env.FOLLOW_SEARCH_TEST_PG_URL;
test('PostgreSQL: scoped edges, indexed peer lookup, literal NFKC profile filtering and exact keyset boundaries', {skip:!pgURL}, async t => {
	const pool = new Pool({connectionString:pgURL,max:1});
	const conn = await pool.connect();
	t.after(async()=>{ await conn.query('ROLLBACK'); conn.release(); await pool.end(); });
	await conn.query(`BEGIN;
		CREATE TEMP TABLE users(id int primary key, name text, handle_id text, bio text, auth_provider text, external_id text, scid text);
		CREATE TEMP TABLE follows(follower_id int, following_id int, created_at timestamptz, primary key(follower_id,following_id));
		CREATE INDEX ON follows(follower_id,created_at DESC,following_id DESC);
		CREATE INDEX ON follows(following_id,created_at DESC,follower_id DESC);
		INSERT INTO users (id,name) VALUES (1,'Owner'),(5,'NOISE');
		INSERT INTO users (id,name,handle_id,bio,auth_provider,external_id,scid) VALUES
			(2,'ＡＬＰＨＡ','Cat','猫 100%_','nyaitter','+0003.0','private-scid'),
			(3,'Alpha 3',NULL,'猫','nyaitter','remote:secret',NULL),(4,'Alpha invalid',NULL,'猫','nyaitter','99999999999999999',NULL);
		INSERT INTO users (id,name,bio) VALUES (6,'Alpha incoming','猫'),(7,'Alpha first','猫'),(8,'Alpha undated','猫'),
			(9,'Alpha undated','猫'),(10,'Alpha tie','猫');
		INSERT INTO follows VALUES (1,5,'2026-01-06'),(1,2,'2026-01-05 00:00:00.444888Z'),(1,3,'2026-01-05 00:00:00.444222Z'),
		(1,4,'2026-01-06'),(1,7,'2026-01-05 00:00:00.444111Z'),(1,8,NULL),(1,9,NULL),(1,10,'2026-01-05 00:00:00.444222Z'),
		(3,1,'2026-02-01'),(2,1,'2026-01-01'),(6,1,'2026-01-10');
		INSERT INTO users SELECT i,'noise' FROM generate_series(1000,8999) i;
		INSERT INTO follows SELECT 8999,i,NOW() FROM generate_series(1000,8998) i;
		ANALYZE users; ANALYZE follows;`);
	const db = new Postgres({connectionString:pgURL});
	const queries=[];
	db.pool = {query(sql,p){queries.push([sql,p]);return conn.query(sql,p);}};
	const page = (fn,terms,cursor=null,limit=1,offset=0) => db[fn](1,limit,offset,{terms,withNextCursor:true,cursor});
	async function all(fn,terms) {
		const ids=[]; let cursor=null;
		do {
			const result=await page(fn,terms,cursor);
			assert.equal(result.search_applied,true); ids.push(...result.users.map(x=>x.id));
			assert.equal(!!result.next_cursor,result.has_more);
			assert.ok(ids.length < 15 && (!cursor || result.next_cursor !== cursor)); cursor=result.next_cursor;
		} while(cursor);
		return ids;
	}
	assert.deepEqual(await all('getFollowing',['猫','alpha']),[9,8,2,10,3,7]);
	assert.deepEqual(await all('getFriends',['猫','alpha']),[3,2]);
	assert.deepEqual(await all('getFollowers',['猫','alpha']),[3,6,2]);
	assert.deepEqual(await all('getFollowing',['@cat#0003','100%_']),[2]);
	assert.deepEqual(await all('getFollowing',['#0002']),[]);
	assert.deepEqual(await all('getFollowing',['private-scid']),[]);
	assert.deepEqual(await all('getFollowing',['remote:secret']),[]);
	const missing=queries.at(-1); const {rows}=await conn.query('EXPLAIN (ANALYZE, FORMAT JSON) '+missing[0],missing[1]);
	const plan=JSON.stringify(rows);
	assert.match(plan,/"Index Cond":"[^"]*follower_id/);
	assert.match(plan,/"Index Cond":"[^"]*id = [^"]*following_id/);
	assert.doesNotMatch(plan,/"Node Type":"Seq Scan"[^}]*"Relation Name":"users"/);
	assert.deepEqual((await page('getFollowing',['猫','alpha'],null,2,2)).users.map(x=>x.id),[2,10]);
});
