'use strict';

// 投稿検索のマージ（全体検索＋グループ検索）で、カーソル・offset の
// どちらの辿り方でも適格な投稿が欠けたり重複したりせず全件に到達
// できることと、発見可能ページのチャンク上限で終端と偽らないことの
// 回帰テスト。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const postsRouter = require('./posts');

const GROUP_ID = '123e4567-e89b-42d3-a456-426614174001';
const BASE = Date.UTC(2026, 0, 1, 0, 0, 0);
const Q = 'apple';

async function startApp(db) {
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('/posts', postsRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return server;
}

async function setup() {
  const db = new InMemoryAdapter();
  const viewer = await db.createUser({ name: 'viewer' });
  const author = await db.createUser({ name: 'author' });
  const group = await db.createGroup({ id: GROUP_ID, ownerId: author.id, name: 'g', visibility: 'open' });
  await db.createGroupMembership({ groupId: group.id, userId: viewer.id, status: 'active' });
  await db.createGroupMembership({ groupId: group.id, userId: author.id, status: 'active' });
  const session = await new SessionManager({ dbAdapter: db }).createSession(viewer.id, {});
  const server = await startApp(db);
  return { db, server, token: session.token, viewer, author, group };
}

async function addPost(ctx, { t, groupPost }) {
  const post = await ctx.db.createPost({
    userId: ctx.author.id,
    content: `${Q} ${groupPost ? 'group' : 'global'} t${t}`,
    ...(groupPost ? { groupId: ctx.group.id } : {}),
    createdAt: new Date(BASE + t * 1000),
  });
  return post.id;
}

async function searchPage(ctx, params) {
  const query = new URLSearchParams({ q: Q, ...params });
  const res = await fetch(`http://127.0.0.1:${ctx.server.address().port}/posts/search?${query}`, {
    headers: { authorization: `Bearer ${ctx.token}` },
  });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  return body;
}

async function traverseCursor(ctx, { limit }) {
  const seen = [];
  let cursor = null;
  for (let i = 0; i < 20; i += 1) {
    const body = await searchPage(ctx, { limit: String(limit), ...(cursor ? { cursor } : {}) });
    seen.push(...body.posts.map((p) => Number(p.id)));
    if (!body.has_next) {
      assert.equal(body.next_cursor, null, 'has_next=false のとき next_cursor は null');
      return seen;
    }
    assert.ok(body.next_cursor, 'has_next=true のとき next_cursor がある');
    cursor = body.next_cursor;
  }
  assert.fail('カーソル遍歴が終わらない');
}

function assertComplete(seen, expectedIds) {
  assert.equal(new Set(seen).size, seen.length, '重複がある');
  assert.deepEqual(new Set(seen), new Set(expectedIds), '到達した投稿の集合が適格な投稿と一致しない');
}

test('検索マージは両ソースとも単独では続きが無くても切り捨てない', async (t) => {
  const ctx = await setup();
  t.after(() => ctx.server.close());
  const ids = [];
  ids.push(await addPost(ctx, { t: 1, groupPost: false }));
  ids.push(await addPost(ctx, { t: 2, groupPost: false }));
  ids.push(await addPost(ctx, { t: 3, groupPost: true }));
  ids.push(await addPost(ctx, { t: 4, groupPost: true }));
  const seen = await traverseCursor(ctx, { limit: 2 });
  assertComplete(seen, ids);
});

test('検索マージは交互配置でもカーソル遍歴で全件に到達できる', async (t) => {
  const ctx = await setup();
  t.after(() => ctx.server.close());
  const ids = [];
  for (let i = 1; i <= 8; i += 1) {
    ids.push(await addPost(ctx, { t: i, groupPost: i % 2 === 0 }));
  }
  const seen = await traverseCursor(ctx, { limit: 2 });
  assertComplete(seen, ids);
});

test('全体とグループの検索は順序を保ち、各回の関係・所属・著者・元投稿を再利用する', async (t) => {
  const ctx = await setup();
  const { db, author, group } = ctx;
  t.after(() => ctx.server.close());
  const first = await db.createUser({ name: 'first' });
  const second = await db.createUser({ name: 'second' });
  const original = await db.createPost({ userId: first.id, content: 'original' });
  const quoted = await db.createPost({ userId: second.id, content: 'quoted' });
  const repost = await db.createPost({
    userId: author.id, groupId: group.id, content: '', viewContent: Q,
    repostTo: original.id, createdAt: new Date(BASE + 1000),
  });
  const globalId = await addPost(ctx, { t: 2, groupPost: false });
  const quote = await db.createPost({
    userId: author.id, groupId: group.id, content: `${Q} quote`,
    repostTo: quoted.id, createdAt: new Date(BASE + 3000),
  });

  const searchGroups = db.searchGroupPostIds.bind(db);
  t.mock.method(db, 'searchGroupPostIds', (viewerId, query, options) =>
    searchGroups(viewerId, query, { ...options, limit: 1 }));
  const relationships = t.mock.method(db, 'getViewerRelationshipSnapshot');
  const memberships = t.mock.method(db, 'getUserGroupIds');
  const authors = t.mock.method(db, 'getPostAuthorsByIds');
  const references = t.mock.method(db, 'getPostReferencesByIds');

  const page = await searchPage(ctx, { limit: '3' });
  assert.deepEqual(page.posts.map((p) => [p.id, p.reposted_post?.id]), [
    [quote.id, quoted.id], [globalId, undefined], [repost.id, original.id],
  ]);
  assert.equal(page.has_next, false);
  assert.equal(page.next_cursor, null);
  assert.equal(references.mock.callCount(), 0);
  assert.equal(memberships.mock.callCount(), 2);
  const expected = [[author.id], [author.id], [second.id], [author.id], [first.id]];
  assert.deepEqual(relationships.mock.calls.map((call) => call.arguments[1]), expected);
  assert.deepEqual(authors.mock.calls.map((call) => call.arguments[0]), expected);
});

test('検索マージは片方のソースが先に尽きても残りに到達できる', async (t) => {
  const ctx = await setup();
  t.after(() => ctx.server.close());
  const ids = [];
  for (let i = 1; i <= 4; i += 1) {
    ids.push(await addPost(ctx, { t: i, groupPost: true }));
  }
  ids.push(await addPost(ctx, { t: 10, groupPost: false }));
  const seen = await traverseCursor(ctx, { limit: 3 });
  assertComplete(seen, ids);
});

test('検索マージは offset 遍歴でも全件に到達できる', async (t) => {
  const ctx = await setup();
  t.after(() => ctx.server.close());
  const ids = [];
  for (let i = 1; i <= 8; i += 1) {
    ids.push(await addPost(ctx, { t: i, groupPost: i % 2 === 0 }));
  }
  const seen = [];
  for (let offset = 0; offset < 20; offset += 2) {
    const body = await searchPage(ctx, { limit: '2', offset: String(offset) });
    seen.push(...body.posts.map((p) => Number(p.id)));
    if (body.posts.length < 2) break;
  }
  assertComplete(seen, ids);
});

test('検索は不可視投稿の長い連なりの先にある公開投稿にも到達できる', async (t) => {
  const db = new InMemoryAdapter();
  const viewer = await db.createUser({ name: 'viewer' });
  const locked = await db.createUser({ name: 'locked', settings: { lock: true } });
  const pub = await db.createUser({ name: 'pub' });
  const server = await startApp(db);
  t.after(() => server.close());
  const session = await new SessionManager({ dbAdapter: db }).createSession(viewer.id, {});
  const ctx = { server, token: session.token };
  const pubIds = [];
  for (let i = 1; i <= 3; i += 1) {
    const p = await db.createPost({ userId: pub.id, content: `${Q} public t${i}`, createdAt: new Date(BASE + i * 1000) });
    pubIds.push(p.id);
  }
  for (let i = 10; i < 10 + 105; i += 1) {
    await db.createPost({ userId: locked.id, content: `${Q} locked t${i}`, createdAt: new Date(BASE + i * 1000) });
  }
  const seen = await traverseCursor(ctx, { limit: 2 });
  assertComplete(seen, pubIds);
});

test('単純検索の時間切れは両方の入口で混雑503となり、0件扱いしない', async t => {
  const config = require('../config');
  const rateLimitEnabled = config.rateLimit.enabled;
  config.rateLimit.enabled = false;
  t.after(() => { config.rateLimit.enabled = rateLimitEnabled; });
  const ctx = await setup();
  t.after(() => ctx.server.close());
  t.mock.method(ctx.db, 'searchPostIds', async () => {
    throw Object.assign(new Error('search timed out'), { code: '57014', statusCode: 503 });
  });
  for (const suffix of ['/search?q=%E5%86%82&limit=8', '/page?mode=search&q=%E5%86%82&limit=8']) {
    const res = await fetch(`http://127.0.0.1:${ctx.server.address().port}/posts${suffix}`, {
      headers: { authorization: `Bearer ${ctx.token}` },
    });
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.match(body.error, /混み合っています/);
    assert.equal(body.posts, undefined);
  }
});

test('simple /posts/page continues raw windows by dated tier cursor, preserves visible offset and legacy beforeId', async (t) => {
  const config = require('../config');
  const rateLimitEnabled = config.rateLimit.enabled;
  config.rateLimit.enabled = false;
  t.after(() => { config.rateLimit.enabled = rateLimitEnabled; });
  const ctx = await setup();
  const { db, author, group } = ctx;
  t.after(() => ctx.server.close());
  const hidden = await db.createUser({ name: 'locked', settings: { lock: true } });
  // Related tags co-occur at least twice. Related-only results are newer than
  // direct results, but must remain in tier 1, not jump into tier 0.
  const add = async (content, seconds, userId = author.id, extra = {}) => (await db.createPost({
    userId, content, tags: [...content.matchAll(/#(\w+)/g)].map(m => m[1]), createdAt: new Date(BASE + seconds * 1000), ...extra
  })).id;
  const directOld = await add('#apple #pear', 10);
  const directNew = await add('#apple #pear', 20);
  const directTie = await add('apple direct', 20);
  const relatedNew = await add('pear newest', 100);
  const relatedOld = await add('pear older', 90);
  const relatedTie = await add('pear tie', 90);
  await add('apple private', 200, hidden.id);
  await add('apple joined group', 300, author.id, { groupId: group.id });
  const expected = [directTie, directNew, directOld, relatedNew, relatedTie, relatedOld];
  // The in-memory adapter does not promise dated raw windows. Emulate the
  // PostgreSQL capability and ordering for the route contract test only.
  db.supportsDatedSearchCursor = true;
  db.postIdsNewest.sort((a,b) => new Date(db.posts.get(b).createdAt) - new Date(db.posts.get(a).createdAt) || b-a);
  const original = db.searchPostIds.bind(db);
  const calls = [];
  t.mock.method(db, 'searchPostIds', (query, limit, offset, beforeId, viewerId, options) => {
    calls.push({ offset, beforeId, cursor: options.cursor, startedAt: options.searchStartedAt });
    return original(query, Math.min(limit, 2), offset, beforeId, viewerId, options);
  });
  async function page(params) {
    const res = await fetch('http://127.0.0.1:' + ctx.server.address().port + '/posts/page?' + new URLSearchParams({ mode: 'search', q: 'apple', ...params }), {
      headers: { authorization: 'Bearer ' + ctx.token },
    });
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));
    return body;
  }
  const first = await page({limit:'5'});
  assert.deepEqual(first.posts.map(p => p.id), expected.slice(0,5));
  assert.equal(first.has_more, true);
  assert.ok(first.next_cursor);
  assert.ok(calls.length >= 3);
  assert.equal(calls[0].cursor, null);
  for (const call of calls.slice(1)) { assert.ok(call.cursor); assert.equal(call.offset,0); }
  assert.equal(new Set(calls.map(call => call.startedAt)).size,1);
  assert.ok(Number.isFinite(calls[0].startedAt));
  const next = await page({limit:'5', cursor:first.next_cursor});
  assert.deepEqual(next.posts.map(p => p.id), expected.slice(5));
  assert.equal(next.has_more,false);
  const offset = await page({limit:'3',offset:'2'});
  assert.deepEqual(offset.posts.map(p => p.id), expected.slice(2,5));
  calls.length = 0;
  const legacy = await page({limit:'1',before_id:String(relatedNew)});
  assert.deepEqual(legacy.posts.map(p => p.id), [directTie]);
  assert.equal(calls[0].beforeId,relatedNew);
  assert.equal(calls[0].startedAt,null);
  // The legacy bound is not traded for a dated raw-window cursor.
  assert.ok(calls.every(call => !call.cursor));
});

test('a later simple-search window timing out does not serialize an incomplete successful page', async (t) => {
  const config = require('../config');
  const rateLimitEnabled = config.rateLimit.enabled;
  config.rateLimit.enabled = false;
  t.after(() => { config.rateLimit.enabled = rateLimitEnabled; });
  const ctx = await setup();
  t.after(() => ctx.server.close());
  for (let i = 1; i <= 5; i++) await addPost(ctx,{ t: i, groupPost:false });
  ctx.db.supportsDatedSearchCursor = true;
  const original = ctx.db.searchPostIds.bind(ctx.db);
  let calls = 0;
  t.mock.method(ctx.db,'searchPostIds', (...args) => {
    if (++calls > 1) throw Object.assign(new Error('search timed out'), {code:'57014',statusCode:503});
    args[1] = 1;
    return original(...args);
  });
  const res = await fetch('http://127.0.0.1:' + ctx.server.address().port + '/posts/page?mode=search&q=apple&limit=3', {
    headers: {authorization:'Bearer '+ctx.token}
  });
  const body=await res.json();
  assert.equal(calls,2);assert.equal(res.status,503);assert.equal(body.posts,undefined);
});

test('PG short conjunction raw windows share one deadline and dated cursor; OR/offset/beforeId retain legacy behavior', async (t) => {
  const config=require('../config'),old=config.rateLimit.enabled;
  config.rateLimit.enabled=false;t.after(()=>{config.rateLimit.enabled=old});
  const ctx=await setup(),db=ctx.db;
  t.after(()=>ctx.server.close());
  const native=new (require('../adapters/database/postgres/PostgresAdapter'))({});
  db.supportsDatedSearchCursor=true;
  db.supportsShortConjunctionSearch=native.supportsShortConjunctionSearch.bind(native);
  const locked=await db.createUser({name:'locked',settings:{lock:true}});
  const muted=await db.createUser({name:'muted'});await db.toggleMute(ctx.viewer.id,muted.id);
  const add=async (content,seconds,userId=ctx.author.id,extra={})=>(await db.createPost({
    userId,content,createdAt:new Date(BASE+seconds*1000),...extra
  })).id;
  const oldId=await add('猫 犬 old',5);
  const newestId=await add('猫 犬 newest',100);
  const tieA=await add('猫 犬 tie-a',10);
  const tieB=await add('猫 犬 tie-b',10);
  const cross=await add('猫 body',50,ctx.author.id,{tags:['犬']});
  const older=await add('猫 犬 older',7);
  await add('猫 犬 private',500,locked.id);
  await add('猫 犬 muted',501,muted.id);
  await add('猫 犬 group',502,ctx.author.id,{groupId:ctx.group.id});
  // This fixture uses Mem for auth/route checks; emulate PG's promised
  // dated raw order, not Mem's insertion order.
  db.postIdsNewest.sort((a,b)=>new Date(db.posts.get(b).createdAt)-new Date(db.posts.get(a).createdAt)||b-a);
  const expected=[newestId,cross,tieB,tieA,older,oldId];
  const original=db.searchPostIds.bind(db),calls=[];
  t.mock.method(db,'searchPostIds',(q,limit,offset,beforeId,viewerId,opts)=>{
    calls.push({q,offset,beforeId,cursor:opts.cursor,startedAt:opts.searchStartedAt});
    return original(q,Math.min(limit,2),offset,beforeId,viewerId,opts);
  });
  async function page(params={}){
    const r=await fetch('http://127.0.0.1:'+ctx.server.address().port+'/posts/page?'+new URLSearchParams({mode:'search',q:'猫 犬',limit:'5',...params}),{headers:{authorization:'Bearer '+ctx.token}});
    const b=await r.json();assert.equal(r.status,200,JSON.stringify(b));return b;
  }
  const first=await page();
  assert.deepEqual(first.posts.map(p=>p.id),expected.slice(0,5));
  assert.equal(first.has_more,true);
  assert.equal(calls.length,3);
  assert.equal(calls[0].cursor,null);
  assert.ok(calls.slice(1).every(c=>c.cursor&&c.offset===0));
  assert.ok(Number.isFinite(calls[0].startedAt));assert.equal(new Set(calls.map(c=>c.startedAt)).size,1);
  calls.length=0;
  const next=await page({cursor:first.next_cursor});
  assert.deepEqual(next.posts.map(p=>p.id),expected.slice(5));assert.equal(next.has_more,false);
  calls.length=0;
  const explicitOffset=await page({offset:'2',limit:'3'});
  assert.deepEqual(explicitOffset.posts.map(p=>p.id),expected.slice(2,5));
  assert.ok(calls.every(c=>!c.cursor&&c.startedAt==null));assert.ok(calls.some(c=>c.offset>0));
  calls.length=0;
  await page({q:'猫 OR 犬',limit:'4'});
  assert.ok(calls.every(c=>!c.cursor&&c.startedAt==null));assert.ok(calls.some(c=>c.offset>0));
  calls.length=0;
  const legacy=await page({limit:'1',before_id:String(cross)});
  assert.deepEqual(legacy.posts.map(p=>p.id),[newestId]);
  assert.ok(calls.every(c=>!c.cursor&&c.startedAt==null));assert.equal(calls[0].beforeId,cross);
});

test('PG short conjunction later-window deadline is a 503, never partial page success', async t=>{
  const config=require('../config'),old=config.rateLimit.enabled;
  config.rateLimit.enabled=false;t.after(()=>{config.rateLimit.enabled=old});
  const ctx=await setup(),db=ctx.db;t.after(()=>ctx.server.close());
  const native=new (require('../adapters/database/postgres/PostgresAdapter'))({});
  db.supportsDatedSearchCursor=true;db.supportsShortConjunctionSearch=native.supportsShortConjunctionSearch.bind(native);
  for(let i=1;i<=5;i++)await db.createPost({userId:ctx.author.id,content:'猫 犬 '+i,createdAt:new Date(BASE+i*1000)});
  const original=db.searchPostIds.bind(db);let calls=0,started;
  t.mock.method(db,'searchPostIds',(...args)=>{
    const opts=args[5];
    if(++calls===1){started=opts.searchStartedAt;args[1]=1;return original(...args)}
    assert.equal(opts.searchStartedAt,started);assert.ok(opts.cursor);assert.equal(args[2],0);
    throw Object.assign(new Error('search timed out'),{code:'57014',statusCode:503});
  });
  const r=await fetch('http://127.0.0.1:'+ctx.server.address().port+'/posts/page?'+new URLSearchParams({mode:'search',q:'猫 犬',limit:'3'}),{headers:{authorization:'Bearer '+ctx.token}});
  const b=await r.json();assert.equal(calls,2);assert.equal(r.status,503);assert.equal(b.posts,undefined);
});
