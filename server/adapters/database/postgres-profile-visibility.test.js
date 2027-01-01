'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const PostgresAdapter = require('./postgres/PostgresAdapter');
const MemoryAdapter = require('./InMemoryAdapter');
const { normalizePostRow } = require('./postgres/sections/postRows');
const { filterViewablePosts } = require('../../utils/postVisibility');

const pgPort=Number(process.env.NYAITTER_TEST_PG_PORT);
test('native profile ACL: correlated reply-parent owner, author lock, row lock, reciprocal follow, blocks, schedules, groups and paging', {skip:!pgPort}, async t => {
  const {Client}=require('pg');
  const conn=new Client({host:'127.0.0.1',port:pgPort,user:'test',database:'postgres'});
  await conn.connect();t.after(()=>conn.end());
  await conn.query(`CREATE TEMP TABLE users(id int primary key, settings jsonb not null default '{}', "block" jsonb not null default '[]');
    CREATE TEMP TABLE follows(follower_id int,following_id int,primary key(follower_id,following_id));
    CREATE TEMP TABLE posts(id int primary key,user_id int,content text,view_content text,tags jsonb,genres jsonb,tags_generated_at timestamptz,extraction_version int,
       attachments jsonb,mask bool,mask_reason text,language text,lock bool,age_rating int,announcement bool,group_id text,group_announcement bool,
       scheduled_at timestamptz,reply_control text,reply_to int,repost_to int,like_count int,star_count int,repost_count int,reply_count int,recommendation_penalty real,created_at timestamptz,post_options jsonb);
    CREATE TEMP TABLE post_impression_metrics(post_id int primary key,impression_view_count int,impression_reaction_count int,impression_detail_count int,impression_raw_count int);
    INSERT INTO users(id,settings,"block") VALUES (1,'{}','[]'),(2,'{"lock":true}','[]'),(3,'{}','[2]'),(4,'{}','[]'),(5,'{}','[]'),(6,'{}','[]');
    INSERT INTO follows VALUES (5,2),(2,5),(6,2);
    INSERT INTO posts(id,user_id,content,view_content,lock,group_id,reply_to,scheduled_at,created_at)
    SELECT id, author, 'body'||id, 'body'||id, locked,g,parent,scheduled,'2026-01-01'::timestamptz+id*interval '1 second'
      FROM (VALUES
        (10,1,false,NULL::text,NULL::int,NULL::timestamptz),(11,3,false,NULL,NULL,NULL),(12,1,true,NULL,NULL,NULL),
        (101,2,false,NULL,10,NULL),(102,2,false,NULL,11,NULL),(103,2,false,NULL,NULL,NULL),(104,2,false,NULL,999,NULL),
        (105,2,false,NULL,10,'2030-01-01'::timestamptz),(106,2,false,'closed-group',10,NULL),(107,2,false,NULL,12,NULL),
        (201,4,true,NULL,10,NULL),(202,4,true,NULL,11,NULL),(203,4,false,NULL,NULL,NULL)
      ) f(id,author,locked,g,parent,scheduled);`);
  const db=new PostgresAdapter({});db.pool=conn;
  // The fixture contains no archived bodies. Use real getProfilePostIds SQL and normalization.
  db._applyPostBodyArchive=async()=>{};
  const mem=new MemoryAdapter();
  for(const u of (await conn.query('SELECT * FROM users')).rows) mem.users.set(u.id,{...u,name:'u'+u.id});
  for(const p of (await conn.query('SELECT * FROM posts')).rows) mem.posts.set(p.id,normalizePostRow(p));
  for(const f of (await conn.query('SELECT * FROM follows')).rows) await mem.toggleFollow(f.follower_id,f.following_id);
  const expected=async(viewer,author)=>{
    const candidates=[...mem.posts.values()].filter(p=>p.userId===author&&p.groupId==null).sort((a,b)=>b.id-a.id);
    return (await filterViewablePosts(mem,candidates,viewer)).map(p=>p.id);
  };
  const read=(viewerId,userId=2,opts={})=>db.getProfilePostIds({viewerId,userId,limit:100,...opts});
  assert.deepEqual(await expected(1,2),[107,101]);
  assert.deepEqual(await expected(5,2),[107,104,103,102,101]);
  assert.deepEqual(await expected(3,2),[]);
  assert.deepEqual(await expected(6,2),[]);
  assert.deepEqual(await expected(1,4),[203,201]);
  // Accumulate all differences first so both false denial and incorrect over-selection are visible.
  const differences=[];
  // The actual profile HTTP route still uses its normal final serializer/audience
  // check. Only its profile candidate lookup is delegated to the native PG fixture.
  const express=require('express'), postsRouter=require('../../routes/posts');
  const SessionManager=require('../../services/auth/SessionManager');
  const session=await new SessionManager({dbAdapter:mem}).createSession(1,{});
  mem.getProfilePostIds=options=>db.getProfilePostIds(options);
  const app=express();
  app.locals.dbAdapter=mem;app.use('/posts',postsRouter);
  const server=await new Promise(resolve=>{const h=app.listen(0,'127.0.0.1',()=>resolve(h))});
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const httpProfile=async(limit)=>{
    const url='http://127.0.0.1:'+server.address().port+'/posts/page?'+new URLSearchParams({mode:'profile',user_id:'2',limit:String(limit)});
    const res=await fetch(url,{headers:{authorization:'Bearer '+session.token}});
    const body=await res.json();
    assert.equal(res.status,200,JSON.stringify(body));
    return body.posts.map(p=>Number(p.id));
  };
  const compare=(label,actual,want)=>{if(JSON.stringify(actual)!==JSON.stringify(want)) differences.push({label,actual,want});};
  for(const viewer of [1,2,3,4,5,6,null]){
    for(const author of [2,4]){
      const want=await expected(viewer,author);
      const out=await read(viewer,author);
      // Logged-out candidates intentionally have no adapter ACL; final audience is
      // authoritative. For signed-in users the SQL prefilter must preserve every
      // viewable row and exclude only those denied by these fixture conditions.
      if(viewer!=null) compare('candidate viewer='+viewer+' author='+author,out.ids,want);
      compare('full visibility viewer='+viewer+' author='+author,(await filterViewablePosts(mem,out.posts,viewer)).map(p=>p.id),want);
    }
  }
  compare('actual HTTP profile route before self-reference',await httpProfile(2),[107,101]);
  const first=await read(1,2,{limit:1});
  compare('latest first',first.ids,[107]);compare('has_more first',first.has_more,true);
  if(first.next_cursor) compare('latest keyset', (await read(1,2,{limit:1,cursor:first.next_cursor})).ids,[101]);
  compare('legacy offset',(await read(1,2,{limit:1,offset:1})).ids,[101]);
  compare('oldest',(await read(1,2,{order:'oldest'})).ids,[101,107]);
  compare('recommended',(await read(1,2,{order:'recommended'})).ids,[107,101]);
  compare('replies only',(await read(1,2,{subType:'replies_only'})).ids,[107,101]);
  compare('posts only',(await read(1,2,{subType:'posts_only'})).ids,[]);
  // Adversarial/orphaned imported self-reference causes the old unqualified condition
  // to become TRUE for unrelated locked posts. Outer audience still protects contents,
  // but prior LIMIT/OFFSET must not consume hidden records.
  await conn.query(`INSERT INTO posts(id,user_id,content,view_content,reply_to,created_at) VALUES(20,1,'self-reference','self-reference',20,'2026-01-01')`);
  mem.posts.set(20,normalizePostRow((await conn.query('SELECT * FROM posts WHERE id=20')).rows[0]));
  const malformed=await read(1);
  compare('self-reference SQL candidate ACL',malformed.ids,[107,101]);
  compare('self-reference final serializer audience',(await filterViewablePosts(mem,malformed.posts,1)).map(p=>p.id),[107,101]);
  compare('actual HTTP profile route after self-reference',await httpProfile(3),[107,101]);
  const limited=await read(1,2,{limit:2});
  compare('self-reference before LIMIT',limited.ids,[107,101]);
  compare('self-reference complete page after final audience',(await filterViewablePosts(mem,limited.posts,1)).map(p=>p.id),[107,101]);
  // Both directions of blocks override the reply exception.
  for(const [who,block] of [[1,'["2"]'],[2,'[1]']]){
    await conn.query('UPDATE users SET "block"=$2::jsonb WHERE id=$1',[who,block]);
    mem.users.get(who).block=JSON.parse(block);
    compare('blocked relationship '+who,(await read(1)).ids,[]);
    await conn.query('UPDATE users SET "block"=\'[]\' WHERE id=$1',[who]);
    mem.users.get(who).block=[];
  }
  assert.deepEqual(differences,[]);
});
