'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
process.env.NYAITTER_RATE_LIMIT_PROFILE_UPDATE_MAX = '400';
const posts = require('./posts');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');

async function setup(t) {
	const db = new InMemoryAdapter();
	const people = await Promise.all(['viewer', 'author', 'other'].map(name => db.createUser({name})));
	const [viewer, author, other] = people;
	const manager = new SessionManager({dbAdapter: db});
	const [a, b] = await Promise.all([viewer, other].map(user => manager.createSession(user.id, {})));
	const app = express();
	app.locals.dbAdapter = db;
	app.use('/posts', posts);
	const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
	t.after(() => server.close());
	async function page(params, token = a.token, path = 'page') {
		const url = new URL('/posts/' + path, 'http://127.0.0.1:' + server.address().port);
		url.search = new URLSearchParams({mode: 'search', ...params});
		const res = await fetch(url, {headers: token ? {authorization: 'Bearer ' + token} : {}});
		const body = await res.json();
		return {status: res.status, cache: res.headers.get('cache-control'), body, ids: (body.posts || []).map(p => Number(p.id))};
	}
	const add = (id, content, createdAt = '2030-01-01T00:00:00Z', extra = {}) =>
		db.createPost({id, content, createdAt, userId: author.id, ...extra});
	return {db, page, add, viewer, author, other, otherToken: b.token};
}

test('検索順は投稿日時・IDで決まり、両方の自分用条件と可視性をページの前に適用する', async t => {
	const {db, add, viewer, other, otherToken, page} = await setup(t);
	for (const id of [22, 19, 11, 91, 7]) await add(id, id === 91 ? 'hiddenword' : 'orange');
	await db.updateUserProfile(viewer.id, {settings: {ng_words: ['hiddenword']}});
	for (const id of [11, 19, 22, 91]) await db.toggleLike(viewer.id, id);
	for (const id of [7, 11, 22, 91]) await db.toggleStar(viewer.id, id);
	await db.toggleLike(other.id, 7);
	const args = {liked: '1', bookmarked: '1', order: 'oldest', limit: '1'};
	const first = await page(args);
	assert.equal(first.status, 200, JSON.stringify(first.body));
	assert.equal(first.cache, 'private, no-store');
	assert.deepEqual(first.ids, [11]);
	assert.match(first.body.next_cursor, /^spage1\./);
	assert.deepEqual((await page({...args, cursor: first.body.next_cursor})).ids, [22]);
	assert.deepEqual((await page({...args, limit: 20, order: 'recommended'})).ids, [22,11]);
	assert.deepEqual((await page({bookmarked:1, order:'latest'})).ids, [22,11,7]);
	assert.deepEqual((await page({liked:1, order:'latest'})).ids, [22,19,11]);
	assert.deepEqual((await page({liked:1, user_id: viewer.id}, otherToken)).ids, [7]);
	assert.equal((await page({liked:1}, null)).status, 401);
	assert.equal((await page({...args,cursor:first.body.next_cursor}, otherToken)).status, 400);
	assert.equal((await page({...args,order:'latest',cursor:first.body.next_cursor})).status, 400);
	assert.equal((await page({...args,q:'orange',cursor:first.body.next_cursor})).status, 400);
	await db.toggleStar(viewer.id, 22);
	assert.deepEqual((await page({...args,cursor:first.body.next_cursor})).ids, []);
});

test('おすすめは新しい近似一致よりも古い直接一致を先に返し、反応数の変動で並びを変えない', async t => {
	const {db, add, page, viewer} = await setup(t);
	await add(8, 'alpine', '2030-01-01T00:00:00Z');
	await add(71, 'alpine', '2030-01-01T00:00:00Z');
	await add(3, 'alpind', '2031-01-01T00:00:00Z');
	await add(90, 'unrelated', '2032-01-01T00:00:00Z');
	const q = {q:'alpine', order:'recommended', limit:1};
	const ids = [];
	let cursor = null;
	do {
		const p = await page(cursor ? {...q, cursor} : q);
		assert.equal(p.status, 200);
		ids.push(...p.ids);
		cursor = p.body.next_cursor;
		if (ids.length === 1) await db.toggleLike(viewer.id, 8);
		assert.ok(ids.length < 6);
	} while(cursor);
	assert.deepEqual(ids, [71,8,3]);
	assert.deepEqual((await page({q:'alpine',order:'latest'})).ids, [3,71,8]);
	assert.deepEqual((await page({q:'alpine',order:'oldest'})).ids, [8,71,3]);
	assert.deepEqual((await page({q:'"alpine"',order:'recommended'})).ids, [71,8]);
	assert.equal((await page({q:'alpine',order:'invalid'})).status, 400);
	assert.deepEqual((await page({q:'alpine'})).ids, (await page({q:'alpine',liked:0})).ids);
	assert.deepEqual((await page({q:'alpine',liked:1}, null, 'search')).ids, (await page({q:'alpine'}, null, 'search')).ids);
});

test('深いオフセットの残り件数と疎な一致を再開時に引き継ぐ', async t => {
	const {db, author, page} = await setup(t);
	// A fixed fixture without generating rewards or timeline events for every row.
	const at = '2026-01-01T00:00:00.000Z';
	for (let id = 1; id <= 2300; id++) {
		const p = {id, userId:author.id, createdAt:at, content:id === 2100 ? 'fixture needle' : 'fixture hay', tags:[]};
		db.posts.set(id, p); db._addPostIndexes(p);
	}
	const deep = {order:'oldest',q:'fixture',offset:2200,limit:1};
	const a = await page(deep);
	assert.equal(a.status, 200);
	assert.deepEqual(a.ids, []); assert.ok(a.body.has_more);
	const b = await page({...deep, cursor:a.body.next_cursor});
	assert.deepEqual(b.ids, [2201]);
	assert.deepEqual((await page({...deep,cursor:b.body.next_cursor})).ids, [2202]);
	const sparse = {order:'oldest',q:'needle',limit:1};
	const c = await page(sparse);
	assert.deepEqual(c.ids, []); assert.ok(c.body.has_more);
	const d = await page({...sparse,cursor:c.body.next_cursor});
	assert.deepEqual(d.ids, [2100]); assert.equal(d.body.has_more,false);
});

test('検索条件が使えない場合は成功扱いせず、通常検索の結果も混ぜない', async t => {
	const {db, page} = await setup(t);
	db.orderedSearchWindow = async () => {
		throw Object.assign(new Error('worker version unavailable'), {statusCode:503});
	};
	const p = await page({order:'oldest',liked:1});
	assert.equal(p.status,503);
	assert.equal(p.body.posts,undefined);
	assert.equal(p.cache,'private, no-store');
});

test('投稿検索 API は高度な演算子の組み合わせを適用する', async t => {
	const { add, page, author, other } = await setup(t);
	const date = '2026-01-15T12:00:00Z';
	await add(100, 'parent', date, { userId: other.id });
	const reply = { replyTo: 100, language: 'ja', attachments: [{ type: 'video' }] };
	await add(101, 'exact phrase https://example.test', date, reply);
	await add(102, 'exact phrase exclude https://example.test', date, reply);
	await add(103, 'exact phrase https://example.test', date, { ...reply, replyTo: null });
	const q = `from:${author.id} to:${other.id} lang:ja has:video has:link since:2026-01-15 until:2026-01-16 "exact phrase" -exclude`;
	for (const path of ['page', 'search']) {
		const result = await page({ q, order: 'latest' }, undefined, path);
		assert.equal(result.status, 200, JSON.stringify(result.body));
		assert.deepEqual(result.ids, [101]);
	}
	assert.equal((await page({ q: 'since:2026-02-29' })).status, 400);
});

test('scoped latest keeps existing exact, related and fuzzy inclusion, tags, raw fallback and dated ties across cursors', async t => {
 const {db,add,page,viewer,other}=await setup(t);
 const at = n=>new Date(Date.UTC(2026,0,1,0,0,n)).toISOString();
 await add(20,'Nyarkdown direct old',at(2),{tags:['nyarkdown','renderer']});
 await add(21,'Nyarkdown direct tie',at(2),{tags:['nyarkdown','renderer']});
 await add(31,'Nyarkdwn near spelling',at(3));
 await add(30,'ordinary body',at(3),{tags:['nyarkdovn']});
 await add(50,'renderer release',at(4));
 await add(10,'Nyarkdown raw fallback',at(1),{viewContent:''});
 await add(60,'Nyarkdown raw only',at(5),{viewContent:'completely unrelated display text'});
 await add(61,'Nyarkdown excludehidden',at(6));
 await db.updateUserProfile(viewer.id,{settings:{ng_words:['excludehidden']}});
 await db.updateUserProfile(other.id,{settings:{lock:true}});
 await add(70,'Nyarkdown private',at(7),{userId:other.id});
 const expected=[50,31,30,21,20,10];
 const found=[];let cursor=null;
 do{
   const result=await page({q:'Nyarkdown',order:'latest',limit:2,...(cursor?{cursor}:{})});
   assert.equal(result.status,200,JSON.stringify(result.body));
   found.push(...result.ids);cursor=result.body.next_cursor;
   if(cursor)assert.match(cursor,/^spage1\./);
   assert.ok(found.length<=expected.length);
 }while(cursor);
 assert.deepEqual(found,expected);
 assert.deepEqual((await page({q:'Nyarkdown',order:'oldest',limit:20})).ids,[10,20,21,30,31,50]);
 assert.deepEqual((await page({q:'Nyarkdown',order:'recommended',limit:20})).ids,[21,20,10,50,31,30]);
});
