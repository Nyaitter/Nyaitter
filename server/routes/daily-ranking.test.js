'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'), path=require('node:path');
const {randomUUID}=require('node:crypto');
const express=require('express');
const {Pool}=require('pg');
const {DatabaseSync}=require('node:sqlite');
const route=require('./ranking');
const {readBoard,startDailyRankings}=require('../services/DailyRankings');
const queries=require('../adapters/database/dailyRankingSql');
const Memory=require('../adapters/database/InMemoryAdapter');
const Postgres=require('../adapters/database/postgres/PostgresAdapter');
const Session=require('../services/auth/SessionManager');
const {serializeUserBrief}=require('../utils/serialize');
const migration=fs.readFileSync(path.join(__dirname,'../migrations/113_daily_rankings.sql'),'utf8');
const asOf='2026-05-10T13:03:22.100Z';
async function http(t,db) {
  const app=express(); app.locals.dbAdapter=db; app.use('/ranking',route);
  const server=await new Promise((r,j)=>{const s=app.listen(0,'127.0.0.1',()=>r(s));s.once('error',j);});
  t.after(()=>new Promise(r=>server.close(r)));
  return (board,token)=>fetch('http://127.0.0.1:'+server.address().port+'/ranking/daily/'+board,{headers:token ? {Authorization:'Bearer '+token}:{}});
}

test('daily HTTP: guest, readiness, scopes, 11 boards, both block directions, mute, independent current post visibility',async t=>{
  const db=new Memory(),accounts=[];
  for(let i=0;i<5;i++)accounts.push(await db.createUser({name:'u'+i}));
  const ids=accounts.map(a=>a.id),[a,b,c,d,e]=ids;
  const get=await http(t,db);
  const token=(await new Session({dbAdapter:db}).createSession(a,{})).token;
  assert.equal((await get('users/likes')).status,401);
  const empty=await get('users/likes',token);assert.equal(empty.status,503);assert.equal((await empty.json()).code,'RANKING_NOT_READY');
  assert.equal((await get('posts/followers',token)).status,400);
  const p=await db.createPost({userId:b,content:'visible'});p.like_count=5;p.impression_raw_count=21;
  const mine=await db.createPost({userId:a,content:'mine'});mine.like_count=2;mine.impression_raw_count=13;mine.impression_view_count=5;mine.impression_reaction_count=1;mine.impression_detail_count=4;
  await db.createPost({userId:a,replyTo:p.id,content:'public reply'});
  for(const flags of [{mask:true},{lock:true},{groupId:'group'},{scheduledAt:'2099-01-02'},{ageRating:18}]) {
    const hidden=await db.createPost({userId:b,replyTo:p.id,content:'excluded',...flags});hidden.impression_raw_count=999;hidden.impression_view_count=999;
  }
  await db.toggleFollow(c,b);
  await db.refreshDailyRanking('2026-05-10',asOf,'2026-05-04');
  for(const [scope,metrics] of Object.entries(queries.metrics))for(const m of metrics) {
    const res=await get(scope+'/'+m,token);assert.equal(res.status,200);assert.equal(res.headers.get('cache-control'),'private, no-store');
    const r=await res.json();assert.equal(r.asOf,asOf);assert.equal(r.history.length,1);assert.equal(r.me.user.id,a);
    assert.deepEqual(r.history[0],{asOf,rank:r.me.rank,score:r.me.score});
    if(scope==='posts'&&m==='replies') assert.deepEqual([r.top[0].score,r.top[0].post.id],[1,p.id]);
    if(scope==='users'&&m==='posts') assert.equal(r.me.score,1);
    if(m==='impressions') assert.equal(r.me.score,13);
    if(m==='aneus') assert.equal(r.me.score,scope==='users'?1.67:3.33);
    if(m==='aneus_rate') assert.equal(r.me.score,50);
  }
  db.users.get(b).block=[a]; db.users.get(a).block=[c]; await db.toggleMute(a,d);
  const ranked=await (await get('users/likes',token)).json();
  assert.deepEqual(new Set(ranked.top.map(r=>r.user.id)),new Set([a,e]));
  db.users.get(b).block=[]; db.users.get(b).freeze='test';
  assert.ok(!(await (await get('posts/likes',token)).json()).top.some(r=>r.user.id===b));
  db.users.get(a).settings.lock=true;
  assert.equal((await (await get('posts/likes',token)).json()).me,null);
});
test('scheduler starts immediately, uses the UTC day (09 JST) not 24h from startup, retries contested snapshots, stops',async()=>{
  const times=[],dates=[];let next,clock=Date.parse('2026-05-10T23:59:59Z'),ready=false;
  const db={async refreshDailyRanking(...args){dates.push(args);return ready;},async getDailyRankingMedalists(){return [];}};
  const runner=startDailyRankings(db,{now:()=>clock,setTimer(fn,ms){next=fn;times.push(ms);return 1;},clearTimer(){}});
  assert.equal(times.at(-1),1); await next();assert.equal(times.at(-1),60000);
  clock+=61000;ready=true;await next();assert.deepEqual(dates.at(-1),['2026-05-11','2026-05-11T00:01:00.000Z','2026-05-05']);
  assert.equal(times.at(-1),86340000); runner.stop();await next();assert.equal(dates.length,2);
});

test('scheduler backs off on repeated build failures and waits for the next day after five',async()=>{
  const times=[];let next,clock=Date.parse('2026-05-10T10:00:00Z');
  const db={async refreshDailyRanking(){throw new Error('synthetic build failure');},async getDailyRankingMedalists(){return [];}};
  const runner=startDailyRankings(db,{now:()=>clock,setTimer(fn,ms){next=fn;times.push(ms);return 1;},clearTimer(){}});
  assert.equal(times.at(-1),1);
  await next();assert.equal(times.at(-1),60_000);
  await next();assert.equal(times.at(-1),120_000);
  await next();assert.equal(times.at(-1),240_000);
  await next();assert.equal(times.at(-1),480_000);
  await next();assert.equal(times.at(-1),50_400_000);
  runner.stop();
});

test('a refresh crossing the scheduled boundary immediately catches up',async()=>{
  const times=[];let next,clock=Date.parse('2026-05-10T23:59:59Z');
  const db={async refreshDailyRanking(){clock+=2000;return true;},async getDailyRankingMedalists(){return [];}};
  const runner=startDailyRankings(db,{now:()=>clock,setTimer(fn,ms){next=fn;times.push(ms);return 1;},clearTimer(){}});
  await next(); assert.equal(times.at(-1),1);
  await next(); assert.equal(times.at(-1),86397000);runner.stop();
});

function manualScheduler(t,db,initialTime) {
  let clock=Date.parse(initialTime),callback,delay;
  const timer=startDailyRankings(db,{now:()=>clock,setTimer(fn,ms){callback=fn;delay=ms;return 1;},clearTimer(){}});
  t.after(()=>timer.stop());
  return {stop:()=>timer.stop(),get delay(){return delay;},tick(){clock+=delay;return callback();}};
}
const firstFollowerBadge=(db,id)=>serializeUserBrief({id,settings:{}},null,{db}).badges
  .some(b=>b.id==='role:ranking:users:followers:1');

test('a failed or interrupted podium read does not lose a generation or overwrite the last good badges',async t=>{
  let version='A',owner=1,onRead;
  const db={async refreshDailyRanking(){return true;},async getDailyRankingVersion(){return version;},
    async getDailyRankingMedalists(){
      const rows=[{scope:'users',metric:'followers',rank:1,user_id:owner}];
      if(onRead) await onRead();return rows;
    }};
  const runner=manualScheduler(t,db,'2026-05-10T10:00:00Z');
  await runner.tick();assert.equal(firstFollowerBadge(db,1),true);
  version='B';owner=2;
  onRead=()=>{throw new Error('synthetic podium unavailable');};
  await runner.tick();assert.equal(firstFollowerBadge(db,1),true);assert.equal(runner.delay,60_000);
  onRead=()=>{version='C';owner=3;}; // Another atomic replacement while B's rows are in flight.
  await runner.tick();assert.equal(firstFollowerBadge(db,1),true);assert.equal(firstFollowerBadge(db,2),false);
  onRead=null;await runner.tick();assert.equal(firstFollowerBadge(db,2),false);assert.equal(firstFollowerBadge(db,3),true);
  let resume;
  version='D';owner=4;onRead=()=>new Promise(resolve=>{resume=resolve;});
  const pending=runner.tick();await new Promise(resolve=>setImmediate(resolve));
  runner.stop();resume();await pending;
  assert.equal(firstFollowerBadge(db,3),true);assert.equal(firstFollowerBadge(db,4),false);
});

test('a metadata check crossing midnight never delays the next daily build',async t=>{
  let clock=Date.parse('2026-05-10T23:57:59Z'),next,delay,crossBoundary=false;const days=[];
  const db={async refreshDailyRanking(day){days.push(day);return true;},async getDailyRankingMedalists(){return [];},
    async getDailyRankingVersion(){if(crossBoundary){clock+=2_000;crossBoundary=false;}return days.at(-1);}};
  const runner=startDailyRankings(db,{now:()=>clock,setTimer(fn,ms){next=fn;delay=ms;return 1;},clearTimer(){}});
  t.after(()=>runner.stop());await next();assert.equal(delay,120_000);
  crossBoundary=true;clock+=delay;await next();assert.equal(delay,1);
  clock+=delay;await next();assert.deepEqual(days,['2026-05-10','2026-05-11']);
});

function schema(pg) {
  return `CREATE TABLE users(id INTEGER PRIMARY KEY,name TEXT,scid TEXT,handle_id TEXT,icon_data TEXT,"freeze" TEXT,shadow BOOLEAN DEFAULT FALSE,auth_provider TEXT,account_operation TEXT,settings ${pg?'JSONB':'TEXT'} DEFAULT '{}',block ${pg?'JSONB':'TEXT'} DEFAULT '[]');
    CREATE TABLE posts(id INTEGER PRIMARY KEY,user_id INTEGER,content TEXT,view_content TEXT,group_id TEXT,mask BOOLEAN DEFAULT FALSE,lock BOOLEAN DEFAULT FALSE,age_rating INTEGER DEFAULT 0,scheduled_at TEXT,reply_to INTEGER,repost_to INTEGER,like_count INTEGER DEFAULT 0,impression_raw_count INTEGER DEFAULT 0,impression_view_count INTEGER DEFAULT 0,impression_reaction_count INTEGER DEFAULT 0,impression_detail_count INTEGER DEFAULT 0);
    CREATE TABLE follows(follower_id INTEGER,following_id INTEGER);
    CREATE TABLE user_mutes(user_id INTEGER,muted_user_id INTEGER);
    CREATE TABLE sessions(token TEXT PRIMARY KEY,user_id INTEGER,session_id TEXT,ip_hash TEXT,ip_masked TEXT,user_agent TEXT,expires_at ${pg?'TIMESTAMPTZ':'TEXT'});
    CREATE TABLE reputation_daily(user_id INTEGER,dimension TEXT,day TEXT,positive REAL,negative REAL,uncapped_positive REAL,uncapped_successes INTEGER,successes INTEGER,cap REAL);
    CREATE TABLE trust_ranks(user_id INTEGER,rank TEXT);`;
}
function seed() {
  return `INSERT INTO users(id,name) VALUES ${Array.from({length:16},(_,i)=>'('+[i+1,"'User"+(i+1)+"'"]+')')};
  UPDATE users SET \"freeze\"='test' WHERE id=14;
  UPDATE users SET settings='{"lock":true}' WHERE id=15;
  UPDATE users SET shadow=TRUE WHERE id=16;
  INSERT INTO posts(id,user_id,content,like_count,impression_raw_count) VALUES ${Array.from({length:16},(_,i)=>'('+[101+i,i+1,"'sample'",20-i,30+i]+')')};
  INSERT INTO posts(id,user_id,content,like_count,impression_raw_count) VALUES(200,1,'tie',20,40),(201,1,'low',1,1);
  INSERT INTO posts(id,user_id,content,reply_to,like_count) VALUES(202,2,'reply',101,0);
  INSERT INTO posts(id,user_id,content,reply_to,group_id,like_count) VALUES(203,13,'excluded',101,'private',999);
  INSERT INTO posts(id,user_id,content,reply_to,mask,like_count) VALUES(204,13,'excluded',101,TRUE,999);
  INSERT INTO posts(id,user_id,content,reply_to,lock,like_count) VALUES(205,13,'excluded',101,TRUE,999);
  INSERT INTO posts(id,user_id,content,reply_to,scheduled_at,like_count) VALUES(206,13,'excluded',101,'2099-01-01',999);
  UPDATE posts SET impression_view_count=5,impression_reaction_count=2,impression_detail_count=3 WHERE id=101;
  UPDATE posts SET impression_reaction_count=1 WHERE id=200;
  UPDATE posts SET impression_detail_count=999 WHERE id IN (203,204,205,206);
  INSERT INTO follows(follower_id,following_id) VALUES(1,2),(2,1),(3,1);`;
}
async function assertResults(db) {
  const board=async (scope,metric,id)=>readBoard(db,scope,metric,{id});
  let r=await board('posts','likes',13);
  assert.equal(r.top.length,10);
  assert.deepEqual(r.top.slice(0,2).map(x=>[x.post.id,x.rank,x.score]),[[101,1,20],[200,2,20]]);
  assert.deepEqual([r.me.post.id,r.me.score,r.me.rank],[113,8,14]);
  assert.equal((await board('users','posts',2)).me.score,1);
  assert.equal((await board('users','likes',1)).me.score,41);
  assert.equal((await board('users','impressions',1)).me.score,71);
  assert.equal((await board('posts','replies',1)).me.score,1);
  assert.equal((await board('users','followers',1)).me.score,2);
  assert.equal((await board('users','aneus',1)).me.score,1.22);
  assert.equal((await board('users','aneus',13)).me.score,0);
  const a=await board('posts','aneus',1);
  assert.deepEqual(a.top.slice(0,2).map(x=>[x.post.id,x.rank,x.score]),[[101,1,3.33],[200,2,0.33]]);
  assert.equal(a.me.post.id,101);
  assert.deepEqual(a.history.at(-1),{asOf:a.asOf,rank:1,score:3.33});
  assert.equal((await board('posts','aneus_rate',1)).me.score,50);
  assert.equal((await board('users','aneus_rate',1)).me.score,60);
  assert.equal((await board('users','aneus_rate',13)).me,null);
  for(const id of [14,15,16])assert.equal((await board('users','likes',id)).me,null);
}
test('D1 ranking SQL: SQLite snapshot, tie order, invisible data, own below tenth, duplicate builder',async()=>{
  const sql=new DatabaseSync(':memory:');sql.exec(schema(false)+migration+seed());
  const insert=sql.prepare('INSERT INTO daily_ranking_days VALUES(?,?,?)');
  insert.run('2026-05-09','2026-05-09T00:00:00.000Z','older-original-version');
  insert.run('2026-05-10',asOf,queries.RATE_BUILD_PREFIX+'a');
  function named(a,b){return {'1':a,'2':b};}
  sql.prepare(queries.snapshotSql(false)).run(named('2026-05-10',queries.RATE_BUILD_PREFIX+'a'));
  sql.prepare(queries.snapshotSql(false)).run(named('2026-05-10','competing-claim'));
  const db={
    async readDailyRanking(s,m,id){return sql.prepare(queries.readSql(false,s)).all(named(m,id));},
    async getUsersByIds(ids){return ids.map(id=>({id,block:[]}));}
  };
  await assertResults(db);
  assert.equal((await readBoard(db,'posts','aneus',{id:1})).history.length,1);
  assert.equal((await readBoard(db,'posts','likes',{id:1})).history.length,2);
  assert.equal(sql.prepare(queries.podiumSql(false)).all().length,29);
  sql.close();
});

test('D1: authenticated worker refresh, read and podium routes use an atomic SQLite batch',async()=>{
  const worker=(await import('../../workers/d1-proxy/src/index.js')).default;
  const sql=new DatabaseSync(':memory:');sql.exec(schema(false)+migration+seed());
  function statement(query){
    const stmt=sql.prepare(query); let args=[];
    const make=()=>/\?\d/.test(query)?[Object.fromEntries(args.map((v,i)=>[String(i+1),v]))]:args;
    return {bind(...vals){args=vals;return this;},run(){return stmt.run(...make());},
      first(){return stmt.get(...make());},all(){return {results:stmt.all(...make())};}};
  }
  const env={AUTH_TOKEN:'synthetic-d1',DB:{prepare:statement,batch(qs){sql.exec('BEGIN');try{
    const out=qs.map(q=>q.run());sql.exec('COMMIT');return out;}catch(e){sql.exec('ROLLBACK');throw e;}}}};
  function req(path,body){return worker.fetch(new Request('https://worker.test/daily-ranking/'+path,
    {method:body?'POST':'GET',headers:{Authorization:'Bearer synthetic-d1'},body:body?JSON.stringify(body):undefined}),env,{});}
  for(let i=0;i<2;i++)assert.equal((await req('refresh',{day:'2026-05-10',asOf,cutoff:'2026-05-04'})).status,200);
  const r=await req('board?scope=posts&metric=likes&id=13');
  assert.equal(r.status,200); assert.equal((await r.json()).find(x=>x.kind==='own').rank,14);
  const a=await req('board?scope=posts&metric=aneus&id=1');
  assert.equal(a.status,200);assert.equal((await a.json()).find(x=>x.kind==='own').score,333);
  assert.equal((await (await req('podium')).json()).length,29);sql.close();
});

async function postgresFixture(t) {
  const uri=process.env.DAILY_RANKING_TEST_PG_URL;
  // Never use or overwrite the caller's existing tables.
  const temp='nyaitter_rank_test_'+randomUUID().replaceAll('-','');
  const setup=new Pool({connectionString:uri,max:1});
  await setup.query('CREATE SCHEMA '+temp);
  const pg=new Pool({connectionString:uri,options:'-c search_path='+temp,max:4});
  t.after(async()=>{await pg.end();await setup.query('DROP SCHEMA '+temp+' CASCADE');await setup.end();});
  await pg.query(schema(true)+migration+seed());
  await pg.query('ALTER TABLE posts ADD COLUMN created_at timestamptz DEFAULT NOW()');
  await pg.query('BEGIN;'+require('node:fs').readFileSync(require('node:path').join(__dirname,'../migrations/135_post_impression_metrics.sql'),'utf8')+'COMMIT;');
  const db=new Postgres({connectionString:uri});db.pool=pg;
  return {db,pg};
}
// Raw adapter rows carry presentation data for the latest card, not for the six older chart points.
async function assertHistoryProjection(db,exec,build,postgres=false) {
  const viewer={id:1}, days=['2026-05-08','2026-05-09','2026-05-10'];
  await exec("UPDATE users SET icon_data='fixture://avatar' WHERE id=1");
  await build(days[0]);await build(days[1]);
  for(const scope of ['users','posts']) {
    const rows=await db.readDailyRanking(scope,'aneus_rate',1);
    const own=rows.filter(r=>r.kind==='own').sort((a,b)=>a.day.localeCompare(b.day));
    assert.equal(own.length,2);
    assert.equal(own[0].rank,own[1].rank);assert.equal(own[0].score,own[1].score);
    assert.ok(['name','scid','handle_id','icon_data','content'].every(k=>own[0][k]===null));
    assert.equal(own[1].icon_data,'fixture://avatar');assert.equal(own[1].name,'User1');
    assert.equal(rows.find(r=>r.kind==='top' && Number(r.user_id)===1).icon_data,'fixture://avatar');
    if(scope==='posts')assert.equal(own[1].content,'sample');
  }
  // No ranking for the viewer on the latest day must not promote an older card to "me".
  await exec(postgres?'UPDATE post_impression_metrics SET impression_view_count=0 WHERE post_id=101':'UPDATE posts SET impression_view_count=0 WHERE id=101');await build(days[2]);
  for(const scope of ['users','posts']) {
    const r=await readBoard(db,scope,'aneus_rate',viewer);
    assert.equal(r.me,null);assert.deepEqual(r.history.map(p=>p.score),scope==='users'?[60,60,null]:[50,50,null]);
  }
  // A historical post is still revalidated against the current visibility of its parent.
  await exec("UPDATE posts SET reply_to=115 WHERE id=101");
  const hidden=await readBoard(db,'posts','aneus_rate',viewer);
  assert.ok(hidden.history.every(p=>p.score===null && p.rank===null));
}
test('D1: ranking history returns only chart values from older eligible dates',async t=>{
  const sql=new DatabaseSync(':memory:');t.after(()=>sql.close());sql.exec(schema(false)+migration+seed());
  const db={readDailyRanking(s,m,id){return sql.prepare(queries.readSql(false,s)).all({'1':m,'2':id});}};
  await assertHistoryProjection(db,q=>sql.exec(q),day=>{
    const token=queries.RATE_BUILD_PREFIX+day;
    sql.prepare('INSERT INTO daily_ranking_days VALUES(?,?,?)').run(day,day+'T00:00:00Z',token);
    sql.prepare(queries.snapshotSql(false)).run({'1':day,'2':token});
  });
});
test('PostgreSQL: ranking history returns only chart values from older eligible dates',{skip:!process.env.DAILY_RANKING_TEST_PG_URL},async t=>{
  const {db,pg}=await postgresFixture(t);
  await assertHistoryProjection(db,q=>pg.query(q),day=>db.refreshDailyRanking(day,day+'T00:00:00Z','2026-05-04'),true);
});

test('PostgreSQL: real HTTP sessions, durable bounded snapshots, frozen changes, duplicate builds and best historical post', {skip:!process.env.DAILY_RANKING_TEST_PG_URL},async t=>{
  const {db,pg}=await postgresFixture(t);
  for (let i=1;i<=8;i++) {
    const day='2026-05-'+String(i).padStart(2,'0');
    const cutoff=new Date(Date.parse(day)-6*86400000).toISOString().slice(0,10);
    await db.refreshDailyRanking(day,day+'T00:00:00.000Z',cutoff);
  }
  await assertResults(db);
  const before=await db.readDailyRanking('posts','likes',13);
  assert.equal(before.filter(r=>r.kind==='own').length,7);
  const last=before.find(r=>r.kind==='top'&&r.rank===1);
  await pg.query('UPDATE posts SET like_count=500 WHERE id=113');
  assert.equal(await db.refreshDailyRanking('2026-05-08','2026-05-08T20:00:00Z','2026-05-02'),true);
  assert.equal((await db.readDailyRanking('posts','likes',13)).find(r=>r.kind==='top'&&r.rank===1).score,last.score);
  const get=await http(t,db), token='local-test-'+randomUUID();
  await pg.query("INSERT INTO sessions(token,user_id,session_id,expires_at) VALUES($1,13,'synthetic',NOW()+interval '1 hour')",[Session.hashToken(token)]);
  const res=await get('posts/likes',token);
  assert.equal(res.status,200);const r=await res.json();assert.equal(r.me.rank,14);assert.equal(r.history.length,7);
  await pg.query('UPDATE posts SET lock=TRUE WHERE id=113');
  const hidden=await (await get('posts/likes',token)).json();assert.equal(hidden.me,null);assert.ok(hidden.history.every(h=>h.rank===null));
  await pg.query("UPDATE users SET \"freeze\"='test' WHERE id=1");
  const current=await (await get('posts/likes',token)).json();
  assert.ok(current.top.every(r=>r.user.id!==1));
  assert.ok((await db.getDailyRankingMedalists()).every(r=>r.user_id!==1));
  // Verify on a many-post/few-user population that retention follows active users, not post count.
  await pg.query("INSERT INTO posts(id,user_id,content,like_count) SELECT n+1000,(n%12)+1,'fixture',n%40 FROM generate_series(1,10000) n");
  await pg.query('ANALYZE posts; ANALYZE users');
  const began=performance.now();
  await db.refreshDailyRanking('2026-05-09','2026-05-09T00:00:00Z','2026-05-03');
  const ms=Math.round(performance.now()-began);
  const n=Number((await pg.query("SELECT count(*) n FROM daily_ranking_entries WHERE day='2026-05-09' AND scope='posts'")).rows[0].n);
  assert.ok(n<=5*(16+10)); t.diagnostic('10k synthetic posts: '+ms+' ms aggregate, '+n+' stored post-ranking rows');
  assert.ok((await db.readDailyRanking('posts','likes',13)).length<=17);
  const locked=await pg.connect();
  try {await locked.query('BEGIN');await locked.query('SELECT pg_advisory_xact_lock(1314473050,113)');
    assert.equal(await db.refreshDailyRanking('2026-05-09','2026-05-09T01:00:00Z','2026-05-03'),false);
  } finally {await locked.query('ROLLBACK');locked.release();}
});

test('PostgreSQL: an atomic same-day rebuild moves badges in the running server without another aggregate', {skip:!process.env.DAILY_RANKING_TEST_PG_URL},async t=>{
  const {db,pg}=await postgresFixture(t),day='2026-05-10';
  assert.equal(await db.getDailyRankingVersion(),null);
  const aggregate=t.mock.method(db,'refreshDailyRanking'),podium=t.mock.method(db,'getDailyRankingMedalists');
  const runner=manualScheduler(t,db,day+'T12:00:00Z');
  await runner.tick();
  assert.equal(firstFollowerBadge(db,1),true);
  const original=await db.getDailyRankingVersion();
  const writer=await pg.connect();
  try {
    await writer.query('BEGIN');
    await writer.query('INSERT INTO follows(follower_id,following_id) VALUES(2,13),(3,13),(4,13)');
    const next=queries.ANEUS_BUILD_PREFIX+randomUUID();
    await writer.query('UPDATE daily_ranking_days SET build_id=$2 WHERE day=$1',[day,next]);
    await writer.query('DELETE FROM daily_ranking_entries WHERE day=$1',[day]);
    await writer.query(queries.snapshotSql(true),[day,next]);
    await runner.tick(); // Other connections cannot see the uncommitted replacement.
    assert.equal(await db.getDailyRankingVersion(),original);assert.equal(firstFollowerBadge(db,1),true);
    assert.equal(podium.mock.callCount(),1);
    await writer.query('COMMIT');
  } catch(err) {await writer.query('ROLLBACK');throw err;} finally {writer.release();}
  assert.notEqual(await db.getDailyRankingVersion(),original);
  assert.equal(runner.delay,120_000);await runner.tick();
  assert.equal(firstFollowerBadge(db,1),false);assert.equal(firstFollowerBadge(db,13),true);
  await runner.tick();assert.equal(podium.mock.callCount(),2);assert.equal(aggregate.mock.callCount(),1);
  // A completed empty snapshot must revoke the previous winners, not preserve them.
  await pg.query(`BEGIN; UPDATE daily_ranking_days SET build_id='aneus:empty' WHERE day='2026-05-10';
    DELETE FROM daily_ranking_entries WHERE day='2026-05-10'; COMMIT`);
  await runner.tick();assert.equal(firstFollowerBadge(db,13),false);
  await runner.tick();assert.equal(podium.mock.callCount(),3);assert.equal(aggregate.mock.callCount(),1);
});

test('an older SQL snapshot cannot fabricate new metrics or hide existing boards',async()=>{
  const sql=new DatabaseSync(':memory:');sql.exec(schema(false)+migration);
  sql.prepare('INSERT INTO daily_ranking_days VALUES(?,?,?)').run('2026-05-09','2026-05-09T00:00:00.000Z','legacy-build');
  const db={async readDailyRanking(s,m,id){return sql.prepare(queries.readSql(false,s)).all({'1':m,'2':id});}};
  for(const scope of ['users','posts']) {
    assert.equal(await readBoard(db,scope,'aneus',{id:1}),null);
    assert.equal(await readBoard(db,scope,'aneus_rate',{id:1}),null);
    assert.ok(await readBoard(db,scope,'likes',{id:1}));
  }
  sql.close();
});

test('a completed ANEUs snapshot predating rates is not labeled as an empty rate snapshot',async()=>{
  const sql=new DatabaseSync(':memory:');sql.exec(schema(false)+migration);
  sql.prepare('INSERT INTO daily_ranking_days VALUES(?,?,?)').run('2026-05-09','2026-05-09T00:00:00.000Z','aneus:before-rate');
  const db={async readDailyRanking(s,m,id){return sql.prepare(queries.readSql(false,s)).all({'1':m,'2':id});}};
  assert.ok(await readBoard(db,'posts','aneus',{id:1}));
  assert.equal(await readBoard(db,'posts','aneus_rate',{id:1}),null);
  sql.close();
});

test('PostgreSQL daily snapshots retain exact global ties, each author best and immediate parent eligibility', {skip:!process.env.DAILY_RANKING_TEST_PG_URL}, async t=>{
  const {db,pg}=await postgresFixture(t);
  // A differential oracle of the intended ranking, rather than asserting SQL
  // implementation details. Include ties, no-reach authors, both references,
  // missing metrics and parents whose own parent is absent (not recursive).
  await pg.query(`
    INSERT INTO users(id,name,shadow,settings,auth_provider,account_operation)
      SELECT n,'fixture-'||n,n%29=0,CASE WHEN n%17=0 THEN '{"lock":true}'::jsonb ELSE '{}'::jsonb END,
       CASE WHEN n%31=0 THEN 'imposter' ELSE 'scratch' END,CASE WHEN n%37=0 THEN 'hold' END
      FROM generate_series(20,70)n;
    INSERT INTO posts(id,user_id,content,like_count,reply_to,repost_to,group_id,lock,mask,age_rating,scheduled_at)
      SELECT n,20+(n%51),'fixture',CASE WHEN n%23=0 THEN NULL ELSE n%7-2 END,
        CASE WHEN n%4=0 THEN n-1 END,
        CASE WHEN n%9=0 THEN n-2 END,CASE WHEN n%47=0 THEN 'private' END,
        CASE WHEN n%53=0 THEN NULL ELSE n%59=0 END,n%61=0,
        CASE WHEN n%67=0 THEN 1 ELSE 0 END,CASE WHEN n%71=0 THEN '2099-01-01' END
      FROM generate_series(300,1900)n;
    UPDATE posts SET user_id=20,group_id=NULL,lock=FALSE,mask=FALSE,age_rating=0,scheduled_at=NULL,
      reply_to=CASE WHEN id=300 THEN 999999 WHEN id=301 THEN 300 WHEN id=302 THEN 302 ELSE NULL END,
      repost_to=CASE WHEN id=303 THEN 999999 ELSE NULL END
      WHERE id BETWEEN 300 AND 304;
    UPDATE post_impression_metrics SET impression_view_count=CASE WHEN post_id%13=0 THEN 0 ELSE post_id%19 END,
      impression_reaction_count=CASE WHEN post_id=304 THEN 1000000000 ELSE post_id%7 END,
      impression_detail_count=CASE WHEN post_id=304 THEN 1000000000 ELSE post_id%5 END,
      impression_raw_count=post_id%29 WHERE post_id>=300;
    DELETE FROM post_impression_metrics WHERE post_id>=305 AND post_id%113=0;
    INSERT INTO follows SELECT 1+(n%13),20+(n%51) FROM generate_series(1,400)n;
  `);
  const [users,posts,metricsRows,follows]=await Promise.all([
    pg.query('SELECT * FROM users'), pg.query('SELECT * FROM posts'),
    pg.query('SELECT * FROM post_impression_metrics'),pg.query('SELECT * FROM follows'),
  ]).then(results=>results.map(r=>r.rows));
  const eligible=new Set(users.filter(u=>u.id>0 && !u.shadow && (u.freeze??'')===''
    && (u.auth_provider??'')!=='imposter' && u.account_operation==null
    && ['false','0'].includes(String(u.settings?.lock??'false'))).map(u=>Number(u.id)));
  const impressions=new Map(metricsRows.map(m=>[Number(m.post_id),m]));
  const candidate=posts.filter(p=>eligible.has(Number(p.user_id)) && p.group_id==null && !p.mask
    && p.lock===false && (p.age_rating??0)===0 && p.scheduled_at==null && impressions.has(Number(p.id)));
  const candidateIds=new Set(candidate.map(p=>Number(p.id)));
  const visible=candidate.filter(p=>['reply_to','repost_to'].every(k=>p[k]==null||candidateIds.has(Number(p[k]))));
  assert.ok(!visible.some(p=>p.id===300));
  assert.ok(visible.some(p=>p.id===301),'eligibility follows candidate parents, not recursively visible ancestors');
  assert.ok(visible.some(p=>p.id===302),'self-reference follows the same immediate candidate rule');
  assert.ok(!visible.some(p=>p.id===303));
  const big=x=>BigInt(x??0);
  const divRound=(n,d)=>d===0n?null:n>=0n?(2n*n+d)/(2n*d):-((2n*(-n)+d)/(2n*d));
  const replyCounts=new Map(),followCounts=new Map(),totals=new Map();
  for(const p of visible) if(p.reply_to!=null)replyCounts.set(Number(p.reply_to),(replyCounts.get(Number(p.reply_to))||0n)+1n);
  for(const f of follows)followCounts.set(Number(f.following_id),(followCounts.get(Number(f.following_id))||0n)+1n);
  const postScores=visible.map(p=>{
    const m=impressions.get(Number(p.id)),reach=big(m.impression_view_count),actions=big(m.impression_reaction_count)+big(m.impression_detail_count);
    const id=Number(p.id),user_id=Number(p.user_id),likes=big(p.like_count),impressionsCount=big(m.impression_raw_count);
    const u=totals.get(user_id)||{posts:0n,likes:0n,impressions:0n,reach:0n,actions:0n,n:0n};
    u.posts+=p.reply_to==null?1n:0n;u.likes+=likes;u.impressions+=impressionsCount;u.reach+=reach;u.actions+=actions;u.n+=1n;totals.set(user_id,u);
    return {id,user_id,likes,replies:replyCounts.get(id)||0n,impressions:impressionsCount,
      aneus:divRound((reach+actions)*100n,3n),aneus_rate:divRound(actions*5000n,reach)};
  });
  const userScores=[...eligible].map(id=>{
    const u=totals.get(id)||{posts:0n,likes:0n,impressions:0n,reach:0n,actions:0n,n:0n};
    return {id,user_id:id,followers:followCounts.get(id)||0n,posts:u.posts,likes:u.likes,impressions:u.impressions,
      aneus:u.n?divRound((u.reach+u.actions)*100n,3n*u.n):0n,aneus_rate:divRound(u.actions*5000n,u.reach)};
  });
  const expected=[];
  for(const [scope,list] of [['posts',postScores],['users',userScores]]) for(const metric of queries.metrics[scope]){
    const rows=list.filter(p=>p[metric]!=null).sort((a,b)=>a[metric]===b[metric]?a.id-b.id:a[metric]>b[metric]?-1:1);
    const seen=new Set();
    for(const [i,p] of rows.entries()){
      const rank=i+1,keep=scope==='users'||rank<=10||!seen.has(p.user_id);seen.add(p.user_id);
      if(keep)expected.push({scope,metric,rank,score:String(p[metric]),entity_id:p.id,user_id:p.user_id,post_id:scope==='posts'?p.id:null});
    }
  }
  const byBoard=(a,b)=>a.scope.localeCompare(b.scope)||a.metric.localeCompare(b.metric)||a.rank-b.rank;
  assert.equal(await db.refreshDailyRanking('2026-05-10',asOf,'2026-05-04'),true);
  const {rows}=await pg.query("SELECT scope,metric,rank,score,entity_id,user_id,post_id FROM daily_ranking_entries WHERE day='2026-05-10'");
  assert.deepEqual(rows.sort(byBoard),expected.sort(byBoard));
});

test('PostgreSQL refresh uses a transaction-local small memory budget without parallel workers',async()=>{
  const calls=[];let released=false;
  const adapter=Object.create(Postgres.prototype);
  const client={async query(sql,params){
    calls.push({sql,params});
    if(sql.includes('pg_try_advisory_xact_lock'))return {rows:[{held:true}]};
    if(sql.startsWith('INSERT INTO daily_ranking_days'))return {rowCount:1};
    return {rows:[]};
  },release(){released=true;}};
  adapter.pool={connect:async()=>client};
  assert.equal(await adapter.refreshDailyRanking('2026-05-10',asOf,'2026-05-04'),true);
  const statements=calls.map(c=>c.sql);
  assert.equal(statements[0],'BEGIN');
  assert.ok(statements.includes("SET LOCAL work_mem = '8MB'"));
  assert.ok(statements.includes('SET LOCAL max_parallel_workers_per_gather = 0'));
  assert.ok(statements.includes(queries.snapshotSql(true)));
  assert.equal(statements.at(-1),'COMMIT');
  assert.ok(released);
});
