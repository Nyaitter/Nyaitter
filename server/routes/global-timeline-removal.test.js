'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { DatabaseSync } = require('node:sqlite');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const PostgresAdapter = require('../adapters/database/postgres/PostgresAdapter');
const D1Adapter = require('../adapters/database/d1/D1Adapter');
const ConnectionManager = require('../services/realtime/ConnectionManager');
const SessionManager = require('../services/auth/SessionManager');
const timelineCache = require('../utils/TimelineCacheManager');

test('HTTP rejects the global timeline before any candidate or cache lookup; all remaining query shapes are scoped', async t => {
  timelineCache.clear();
  const db = new InMemoryAdapter();
  const viewer = await db.createUser({name:'viewer'});
  const author = await db.createUser({name:'followed'});
  const other = await db.createUser({name:'other'});
  await db.toggleFollow(viewer.id, author.id);
  await db.toggleFollow(author.id, viewer.id);
  const followed = await db.createPost({userId:author.id, content:'distinct topic'});
  const privatePost = await db.createPost({userId:other.id, content:'distinct topic private', visibility:'private'});
  const announcement = await db.createPost({userId:other.id, content:'announcement', announcement:true});
  const random = await db.createPost({userId:other.id, content:'unrelated'});
  await db.toggleLike(viewer.id, followed.id);
  await db.toggleStar(viewer.id, announcement.id);
  const {token} = await new SessionManager({dbAdapter:db}).createSession(viewer.id, {});
  const app = express();
  app.locals.dbAdapter=db;
  app.use('/posts', require('./posts'));
  const server = await new Promise(resolve=>{ const s=app.listen(0,'127.0.0.1',()=>resolve(s)); });
  t.after(()=>{server.closeAllConnections();server.close();timelineCache.clear();});
  async function call(path) {
    const result=await fetch('http://127.0.0.1:'+server.address().port+path,{headers:{authorization:'Bearer '+token}});
    return {status:result.status, cache:result.headers.get('cache-control'), body:await result.json()};
  }
  let discovery=0, recommendations=0, recent=0;
  for(const [method, increment] of [
    ['getTimelinePostIds',()=>discovery++],['getRecommendedPostIds',()=>recommendations++],['getRecentPostScoringRows',()=>recent++],
  ]) {
    const original=db[method].bind(db);
    db[method]=(...args)=>{increment(); return original(...args);};
  }
  // The raw global-list adapter method must not exist.
  assert.equal(db.getRecentPosts, undefined);
  // Seed precisely the former cache keys, simulating a stale pre-removal page.
  for (const key of [
    JSON.stringify(['posts','all','latest',viewer.id,'',30,0,0,'','full']),
    JSON.stringify(['timeline','all','latest','','','','','',viewer.id,'',30,0,0,0,'','full']),
  ]) timelineCache.setPayload(key,{posts:[{id:random.id}],has_more:false,next_cursor:null});
  const before=[discovery,recommendations,recent];
  let cacheReads=0;
  const restore=[];
  for(const method of ['getPayload','getIds']){
    const original=timelineCache[method];
    timelineCache[method]=function(...args){cacheReads++;return original.apply(this,args);};
    restore.push(()=>{timelineCache[method]=original;});
  }
  t.after(()=>restore.forEach(fn=>fn()));
  for (const base of ['/posts?','/posts/page?mode=timeline&','/posts/ids?']) {
    for (const tab of ['all','recent','ALL','unknown','']) {
      const {status,cache,body}=await call(base+'tab='+tab);
      const retired=tab==='all'||tab==='recent';
      assert.equal(status,retired?410:400,base+tab);
      assert.equal(body.code,retired?'global_timeline_removed':'invalid_timeline_tab');
      assert.equal(Object.hasOwn(body,'posts'),false);
      assert.equal(Object.hasOwn(body,'ids'),false);
      assert.equal(cache,'private, no-store');
    }
  }
  assert.deepEqual([discovery,recommendations,recent],before);
  assert.equal(cacheReads,0);
  for (const mode of ['all','recent']) assert.equal((await call('/posts/page?mode='+mode)).status,400);
  const ids = body => (body.posts || []).map(p=>Number(p.id)).sort((a,b)=>a-b);
  const explicit = await call('/posts/recommended');
  assert.equal(explicit.status,200);
  for (const path of ['/posts','/posts?tab=foryou','/posts/page','/posts/page?tab=foryou','/posts/ids','/posts/ids?tab=foryou']) {
    const response=await call(path);
    assert.equal(response.status,200,path);
    assert.deepEqual(response.body.ids ? response.body.ids.slice().sort((a,b)=>a-b) : ids(response.body),ids(explicit.body),path);
  }
  assert.ok(recommendations>0);
  assert.equal(discovery,0);
  assert.equal(recent,0);
  for(const tab of ['following','friends','announce']) {
    const expected=tab==='announce'?[announcement.id]:[followed.id];
    for(const path of ['/posts?tab=','/posts/page?tab=','/posts/ids?tab=']) {
      const response=await call(path+tab);
      assert.equal(response.status,200);
      assert.deepEqual(response.body.ids || ids(response.body), expected, path+tab);
    }
  }
  for(const path of [
    '/posts/page?mode=search',
    '/posts/page?mode=search&order=latest',
    '/posts/page?mode=search&order=oldest&q=%20%20',
    '/posts/search',
  ]) {
    const response=await call(path);
    assert.equal(response.status,200);
    assert.deepEqual(response.body.posts,[],path);
  }
  assert.deepEqual(ids((await call('/posts/page?mode=search&q=distinct&order=latest')).body),[followed.id]);
  assert.deepEqual(ids((await call('/posts/page?mode=search&liked=1')).body),[followed.id]);
  assert.deepEqual(ids((await call('/posts/page?mode=search&bookmarked=1')).body),[announcement.id]);
  assert.deepEqual(ids((await call('/posts/page?mode=profile&sub_type=all&user_id='+other.id)).body),[announcement.id,random.id]);
  assert.equal((await call('/posts/'+privatePost.id)).status,404);
});

test('all database adapters reject retired/unknown tabs and delegate foryou/default to recommendation',async()=>{
  for(const Adapter of [InMemoryAdapter,PostgresAdapter,D1Adapter]){
    const adapter=Object.create(Adapter.prototype);
    assert.equal(adapter.getRecentPosts,undefined);
    let calls=0;
    adapter.getRecommendedPostIds=async params=>{calls++;return {params,ids:[42],has_more:false};};
    for(const tab of ['all','recent','ALL','unrecognized','',null]){
      await assert.rejects(adapter.getTimelinePostIds({tab}),error=>error.statusCode===(tab==='all'||tab==='recent'?410:400));
    }
    for(const tab of ['foryou',undefined]){
      const params={viewerId:12,limit:8,offset:3,beforeId:5,cursor:'cursor',cursorCreatedAt:'2026-12-01T00:00:00Z',cursorId:5};
      const result=await adapter.getTimelinePostIds({tab,...params});
      assert.deepEqual(result,{params,ids:[42],has_more:false},Adapter.name);
    }
    assert.equal(calls,2);
  }
});

test('real D1 worker rejects retired or absent tabs without SQL and keeps scoped timelines', async t=>{
  const worker=(await import('../../workers/d1-proxy/src/index.js')).default;
  const sqlite=new DatabaseSync(':memory:');
  t.after(()=>sqlite.close());
  sqlite.exec(`
    CREATE TABLE users(id INTEGER PRIMARY KEY, auth_provider TEXT, shadow INTEGER, freeze TEXT, account_operation TEXT, settings TEXT DEFAULT '{}');
    INSERT INTO users(id) VALUES(1),(2),(9),(10);
    CREATE TABLE posts(id INTEGER, user_id INTEGER, group_id TEXT, reply_to INTEGER, announcement INTEGER, created_at TEXT,
      repost_to INTEGER, lock INTEGER, scheduled_at TEXT, post_options TEXT DEFAULT '{}',
      content TEXT DEFAULT 'raw body', attachments TEXT DEFAULT '[{}]',
      like_count INTEGER DEFAULT 2, star_count INTEGER DEFAULT 3, repost_count INTEGER DEFAULT 1, reply_count INTEGER DEFAULT 4,
      tags TEXT DEFAULT '["fixture"]', genres TEXT DEFAULT '[]', recommendation_penalty REAL DEFAULT 0.5);
    CREATE TABLE follows(follower_id INTEGER,following_id INTEGER);
    INSERT INTO follows VALUES (7,1),(1,7);
    INSERT INTO posts(id,user_id,group_id,reply_to,announcement,created_at) VALUES (1,1,NULL,NULL,0,'2026-12-01'),(2,2,NULL,NULL,1,'2026-12-02'),(3,1,'g',NULL,1,'2026-12-03');
  `);
  let sqlCalls=0;
  const db={prepare(sql){sqlCalls++; let args=[];return {bind(...values){args=values;return this;},async all(){return {results:sqlite.prepare(sql).all(...args)};}};}};
  async function call(tab) {
    const response=await worker.fetch(new Request('https://fixture.invalid/posts/timeline/ids',{
      method:'POST',headers:{authorization:'Bearer local-fixture','content-type':'application/json'},body:JSON.stringify({tab,viewerId:7}),
    }),{DB:db,AUTH_TOKEN:'local-fixture'},{});
    return {status:response.status,body:await response.json()};
  }
  for(const tab of ['all','recent','foryou','unknown','',undefined]) {
    const response=await call(tab);
    assert.equal(response.status,tab==='all'||tab==='recent'?410:400);
  }
  assert.equal(sqlCalls,0);
  const env={DB:db,AUTH_TOKEN:'local-fixture'};
  const headers={authorization:'Bearer local-fixture'};
  const old=await worker.fetch(new Request('https://fixture.invalid/posts/recent',{headers}),env,{});
  assert.equal(old.status,404);
  assert.equal(sqlCalls,0);
  const scoring=await worker.fetch(new Request('https://fixture.invalid/recommendations/users/scoring-posts?limit=2',{headers}),env,{});
  assert.equal(scoring.status,200);
  const rows=await scoring.json();
  assert.deepEqual(rows.map(row=>row.id),[2,1]);
  for(const row of rows) {
    assert.deepEqual(Object.keys(row).sort(), ['id','user_id','created_at','like_count','star_count','repost_count','reply_count','tags','genres','recommendation_penalty'].sort());
    assert.deepEqual(row.tags,['fixture']);
    assert.equal(row.like_count,2);
    assert.equal(row.recommendation_penalty,0.5);
  }
  const adapter=Object.create(D1Adapter.prototype);
  adapter._read=async path=>{
    const response=await worker.fetch(new Request('https://fixture.invalid'+path,{headers}),env,{});
    assert.equal(response.status,200);
    return response.json();
  };
  assert.deepEqual(await adapter.getRecentPostScoringRows(2),rows);
  sqlite.exec(`INSERT INTO posts(id,user_id,created_at,post_options) VALUES(4,9,'2030-01-01','{"visibility":"private"}');
    INSERT INTO posts(id,user_id,created_at,scheduled_at) VALUES(5,9,'2030-01-02','2031-01-01');
    INSERT INTO posts(id,user_id,created_at,repost_to) VALUES(6,9,'2030-01-03',1);
    UPDATE users SET settings='{"lock":true}' WHERE id=10;
    INSERT INTO posts(id,user_id,created_at) VALUES(7,10,'2030-01-04');`);
  assert.deepEqual(await adapter.getRecentPostScoringRows(2),rows);
  for(const [tab,expected] of [['following',[1]],['friends',[1]],['announce',[2]]]) {
    const response=await call(tab);
    assert.equal(response.status,200);
    assert.deepEqual(response.body.ids,expected);
  }
});

test('retired realtime stream cannot register or broadcast, supported subscriptions still work',()=>{
  const manager=new ConnectionManager();
  const socket={readyState:1,send(){},bufferedAmount:0};
  manager.register(7,socket);
  for(const stream of ['all','recent','ALL','unknown']) manager.subscribeTimeline(7,socket,stream);
  assert.equal(manager.socketsByTimelineStream.size,0);
  assert.equal(manager.publishPostToAllStream,undefined);
  assert.equal(manager.publishPostToTimelineStreams,undefined);
  for(const stream of ['following','foryou','group:123e4567-e89b-42d3-a456-426614174006']){
    manager.subscribeTimeline(7,socket,stream);
    assert.ok(manager.socketsByTimelineStream.get(stream)?.has(socket));
  }
});
