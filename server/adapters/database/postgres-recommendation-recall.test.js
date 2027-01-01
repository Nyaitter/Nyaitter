'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {Client} = require('pg');
const PostgresAdapter = require('./postgres/PostgresAdapter');
const {readCandidateReactionIds}=require('../../utils/authorOpportunity');
const port = Number(process.env.NYAITTER_TEST_PG_PORT);

async function setup(t, interests=[]) {
  const db = new Client({host:'127.0.0.1',port,user:'test',database:'postgres'});await db.connect();t.after(()=>db.end());
  await db.query(`
    CREATE TEMP TABLE users(id int PRIMARY KEY,shadow boolean,settings jsonb);
    CREATE TEMP TABLE posts(id int PRIMARY KEY,user_id int NOT NULL,created_at timestamptz,reply_to int,group_id int,
      "lock" boolean,tags jsonb,genres jsonb,repost_to int,like_count int,star_count int,repost_count int,reply_count int,recommendation_penalty float, scheduled_at timestamptz);
    CREATE TEMP TABLE follows(follower_id int,following_id int,created_at timestamptz,PRIMARY KEY(follower_id,following_id));
    CREATE TEMP TABLE group_memberships(group_id int,user_id int,status text);
    CREATE TEMP TABLE likes(user_id int,post_id int,created_at timestamptz,PRIMARY KEY(user_id,post_id));
    CREATE TEMP TABLE stars(LIKE likes INCLUDING ALL);
    INSERT INTO users VALUES(21,false,'{}'),(22,false,'{}'),(23,false,'{"lock":true}'),(24,true,'{}'),(25,false,'{}'),(26,false,'{}');
    CREATE INDEX ON posts(created_at DESC,id DESC) INCLUDE(user_id,group_id,"lock",tags,genres,like_count,star_count,repost_count,reply_count,recommendation_penalty) WHERE reply_to IS NULL;
    CREATE INDEX ON posts USING gin(tags);CREATE INDEX ON posts USING gin(genres);
    CREATE INDEX ON follows(follower_id,created_at DESC);
    INSERT INTO posts SELECT i,21,NOW()-i*interval '1 second',NULL,NULL,false,'["猫"]','[]',NULL,0,0,0,0,0,NULL FROM generate_series(1001,1900)i;
    INSERT INTO posts VALUES
      (11,22, NOW()-interval '1 hour',NULL,NULL,false,'["開発"]','[]',NULL,0,0,0,0,0,NULL),
      (12,23, NOW()-interval '1 hour',NULL,NULL,false,'["開発"]','[]',NULL,0,0,0,0,0,NULL),
      (13,24, NOW()-interval '1 hour',NULL,NULL,false,'["開発"]','[]',NULL,0,0,0,0,0,NULL),
      (14,25, NOW()-interval '1 hour',NULL,99,false,'["開発"]','[]',NULL,0,0,0,0,0,NULL),
      (15,26, NOW()-interval '1 hour',NULL,NULL,false,'["開発"]','[]',NULL,0,0,0,0,0,NULL);
    ANALYZE posts;
  `);
  const adapter = Object.create(PostgresAdapter.prototype);
  adapter._flushPendingAffinityForUser=async()=>{};
  adapter._getTopAffinityRows=async(_,kind)=>({rows:kind==='keyword'?interests.map(keyword=>({keyword,score:20,updated_at:new Date()})):[]});
  adapter.getUserById=async()=>({block:[26]});
  adapter.getMuteIds=async()=>[];
  adapter.getPostFeedbackForUser=async()=>({});
  adapter._likeTotalsReady=async()=>true;
  adapter.getRecommendationValueEvidence=async()=>new Map();
  adapter.getReputationProfiles=async()=>({});
  adapter.getViewedPostIds=async()=>new Set();
  const calls=[];
  adapter.pool={query:async(sql,params)=>{
    if (/FROM (posts p|follows\b|unnest\(\$2::int\[\]\) AS cand|unnest\(\$1::int\[\]\)(?: WITH ORDINALITY)? AS requested)/.test(sql)&& !sql.includes("INTERVAL '7 days'")) {
      const {rows} = await db.query(sql,params);calls.push({sql,params,rows});return {rows};
    }
    return {rows:[]};
  }};
  return {adapter,db,calls};
}

test('an older followed author beyond 50000 is still retrieved and scored as directly followed', {skip:!port}, async t=>{
  const {adapter,db,calls}=await setup(t,[]);
  await db.query("INSERT INTO follows SELECT 1,i,NOW()+i*interval '1 second' FROM generate_series(10001,70000)i; INSERT INTO follows VALUES(1,22,NOW()-interval '1 day'); ANALYZE follows");
  adapter._authorExposureCache=new Map([[22,{measured:true,views:0,expiresAt:Infinity}]]);
  const page=await adapter.getRecommendedPostIds({viewerId:1,limit:30});
  assert.ok(page.ids.includes(11),'old followed author must reach selection');
  const sample=calls.find(c=>c.sql.includes('ORDER BY created_at DESC, following_id ASC'));
  assert.equal(sample.rows.length,301);
  assert.equal(adapter._followCache.get(1).follows.size,301);
  assert.ok(!adapter._followCache.get(1).follows.has(22),'candidate lookups must not mutate the sample');
  const found=calls.find(c=>c.sql.includes('following_id = ANY($2::int[])'));
  assert.deepEqual(found.rows,[{following_id:22}]);
  const supplement=calls.find(c=>c.sql.includes("INTERVAL '30 days'")&&c.sql.includes('EXISTS (SELECT 1 FROM follows'));
  assert.ok(supplement.rows.some(row=>row.id===11));
});

test('existing affinity budget recovers an underexposed relevant author hidden by a dominant topic', {skip:!port}, async t=>{
  const {adapter,calls}=await setup(t,['猫','開発']);
  adapter._authorExposureCache=new Map([[22,{measured:true,views:0,expiresAt:Infinity}],[21,{measured:true,views:999,expiresAt:Infinity}]]);
  const page=await adapter.getRecommendedPostIds({viewerId:1,limit:30});
  const channel=calls.filter(c=>c.sql.includes('p.tags ?|'));
  assert.equal(channel.length,2);
  assert.equal(channel[0].rows.length,200);
  assert.ok(channel[0].rows.every(p=>p.user_id===21));
  assert.deepEqual(channel[1].params[1],['開発']);
  assert.deepEqual(channel[1].rows.map(p=>p.id),[11]); // locked, shadowed, inaccessible group, blocked excluded
  assert.ok(page.ids.includes(11));
  const cache=adapter._channelRowsCache.get(1);
  assert.equal(cache.rows[1].length,200);
  assert.equal(new Set(cache.rows[1].map(row=>row.user_id)).size,2);
});

test('old reactions and unknown historical timestamps are candidate memberships, not new opportunities', {skip:!port}, async t=>{
  const {adapter,db}=await setup(t,['猫','開発']);
  await db.query(`
    INSERT INTO likes SELECT 1,i,NOW() FROM generate_series(20000,20400)i;
    INSERT INTO stars SELECT 1,i,NOW() FROM generate_series(20500,20900)i;
    INSERT INTO likes VALUES(1,1001,NULL);
    INSERT INTO stars VALUES(1,1002,NOW()-interval '400 days');
    INSERT INTO posts VALUES
      (99001,1,NOW(),NULL,NULL,false,'[]','[]',11,0,0,0,0,0,NULL),
      (99002,1,NOW(),NULL,NULL,false,'[]','[]',1003,0,0,0,0,0,NOW()+interval '1 day');
  `);
  assert.deepEqual(await readCandidateReactionIds(adapter,1,[1001,1002,11,1003]),new Set([1001,1002,11]));
});
