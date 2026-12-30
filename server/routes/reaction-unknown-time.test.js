'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { randomBytes } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const PostgresAdapter = require('../adapters/database/postgres/PostgresAdapter');
const SessionManager = require('../services/auth/SessionManager');
const timelineCacheManager = require('../utils/TimelineCacheManager');

async function verify(t, db) {
  const pg = db instanceof PostgresAdapter;
  timelineCacheManager.clear();
  const app = express();
  app.use((req, _res, next) => { req._clientIp = pg ? '192.0.2.78' : '192.0.2.79'; next(); });
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('/posts', require('./posts'));
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const author = await db.createUser({name:'author'});
  const actor = await db.createUser({name:'historical actor'});
  const modern = await db.createUser({name:'modern actor'});
  const sessions=new SessionManager({dbAdapter:db});
  const token=(await sessions.createSession(actor.id,{})).token;
  const authorToken=(await sessions.createSession(author.id,{})).token;
  async function request(path, method = 'GET', accessToken = token) {
    const response = await fetch('http://127.0.0.1:'+server.address().port+path,{
      method,headers:{authorization:'Bearer '+accessToken, accept:'application/json'},
    });
    const body = await response.json();
    assert.equal(response.status,200,JSON.stringify(body));
    return body;
  }
  const genres=[{id:'daily',score:1,minis:[{id:'family',score:1}]}];
  const fresh=await db.createPost({userId:author.id,content:'fresh',tags:['common'],genres});
  const old=await db.createPost({userId:author.id,content:'old',tags:['common'],genres});
  const oldOnly=await db.createPost({userId:author.id,content:'old only',tags:['historic-only'],genres});
  await db.toggleLike(actor.id,fresh.id);
  await db.toggleStar(actor.id,fresh.id);
  // Imported relations still represent actual membership; their event time is unknown.
  async function unknown(post) {
    if(pg) {
      await db.pool.query('INSERT INTO likes(user_id,post_id,created_at) VALUES ($1,$2,NULL)',[actor.id,post.id]);
      await db.pool.query('INSERT INTO stars(user_id,post_id,created_at) VALUES ($1,$2,NULL)',[actor.id,post.id]);
    } else {
      for (const [map,index,count] of [[db.likes,db.likedPostIdsByUser,db.likeCountByPost],[db.stars,db.starredPostIdsByUser,db.starCountByPost]]) {
        map.set(actor.id+':'+post.id,null);
        db._updateUserReactionIndex(index,actor.id,post.id,true);
        count.set(post.id,1);
      }
    }
    await db.auditAndHealPostCounters(post.id);
  }
  await unknown(old);await unknown(oldOnly);
  await db.toggleLike(modern.id,old.id);
  const profile=()=>db.getUserRecommendationProfile(actor.id);
  function score(p,field,key) { return Number(p[field].find(x=>(x.keyword??x.genre)===key)?.score || 0); }
  async function checkProfile(expected) {
    const p=await profile();
    assert.equal(score(p,'affinities','common'),expected);
    assert.equal(score(p,'affinities','historic-only'),0);
    assert.ok(p.reacted.includes(fresh.id));
    assert.equal(p.reacted.includes(old.id),expected>4);
    assert.equal(p.reacted.includes(oldOnly.id),false);
  }
  const ordered=[old.id,oldOnly.id].sort((a,b)=>a-b);
  assert.deepEqual(await db.getLikeIds(actor.id),[fresh.id,...ordered]);
  assert.deepEqual(await db.getStarIds(actor.id),[fresh.id,...ordered]);
  assert.deepEqual(await db.getLikeIds(actor.id,{limit:1,offset:1}),ordered.slice(0,1));
  const likes=await request('/posts/'+old.id+'/likes','GET',authorToken);
  assert.deepEqual(likes.likes.map(x=>x.id),[modern.id,actor.id]);
  assert.equal(likes.likes[1].liked_at,null);
  assert.equal((await db.getStarsOfPost(old.id))[0].starred_at,null);
  assert.deepEqual(await db.listPositivePostUsers(old.id,20,author.id),[modern.id]);
  assert.deepEqual(await db.listPositivePostUsers(oldOnly.id,20,author.id),[]);
  assert.deepEqual(await db.getTrustReactionActivity([actor.id],Date.now()),{[actor.id]:{dayCount:1,weekCount:1}});
  await checkProfile(4);
  await db.recomputeUserAffinities();
  await checkProfile(4);
  const previousTotals=pg ? (await db.pool.query('SELECT total FROM user_like_totals WHERE user_id=$1',[actor.id])).rows[0].total : null;
  if(pg) assert.equal(Number(previousTotals),1);
  const details=await request('/posts/'+old.id);
  assert.equal(details.post.like_count,2);
  assert.equal(details.post.star_count,1);
  assert.equal(await db.hasUserLikedPost(actor.id,old.id),true);
  assert.equal(await db.hasUserStarredPost(actor.id,old.id),true);
  const unliked=await request('/posts/'+old.id+'/like','POST');
  const unstarred=await request('/posts/'+old.id+'/star','POST');
  assert.equal(unliked.liked,false);assert.equal(unliked.count,1);
  assert.equal(unstarred.starred,false);assert.equal(unstarred.count,0);
  await checkProfile(4);
  if(pg) assert.equal((await db.pool.query('SELECT total FROM user_like_totals WHERE user_id=$1',[actor.id])).rows[0].total,previousTotals);
  assert.deepEqual(await db.getTrustReactionActivity([actor.id],Date.now()),{[actor.id]:{dayCount:1,weekCount:1}});
  const liked=await request('/posts/'+old.id+'/like','POST');
  const starred=await request('/posts/'+old.id+'/star','POST');
  assert.equal(liked.liked,true);assert.equal(liked.count,2);
  assert.equal(starred.starred,true);assert.equal(starred.count,1);
  await checkProfile(8);
  assert.ok((await db.listPositivePostUsers(old.id,20,author.id)).includes(actor.id));
  assert.deepEqual(await db.getTrustReactionActivity([actor.id],Date.now()),{[actor.id]:{dayCount:2,weekCount:2}});
}

test('Memory: unknown reaction time preserves state without fresh affinity, Trust or ordering', async t => verify(t,new InMemoryAdapter()));
const port=Number(process.env.NYAITTER_TEST_PG_PORT);
test('Postgres: unknown reaction time preserves state without fresh affinity, Trust or ordering',{skip:!port},async t=>{
  const {Client}=require('pg');
  const root='postgres://test@127.0.0.1:'+port+'/';
  const name='test_unknown_reaction_'+randomBytes(8).toString('hex');
  const admin=new Client({connectionString:root+'postgres'});
  await admin.connect();await admin.query('CREATE DATABASE '+name);
  const db=new PostgresAdapter({connectionString:root+name});
  t.after(async()=>{db.attachmentCleanup.stop();await db.disconnect();try{await admin.query('DROP DATABASE '+name);}finally{await admin.end();}});
  execFileSync(process.execPath,[require.resolve('../migrations/migrate')],{env:{...process.env,DB_ADAPTER:'postgres',DATABASE_URL:root+name},stdio:'pipe'});
  await db.connect();await verify(t,db);
});
