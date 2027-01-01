'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const {readFileSync} = require('node:fs');
const { pathToFileURL } = require('node:url');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');

// D1 プロキシのおすすめ候補が、サーバー側の採点（scoreRecommendedPosts）が
// 根拠にするカウンタ列と recommendation_penalty を Postgres 実装と同じく返すことを、
// 実物の Worker を SQLite スタブで実行して固定する。
function d1Binding(sqlite) {
  return {
    prepare(sql) {
      let args = [];
      return {
        bind(...values) { args = values; return this; },
        async run() {
          const info = sqlite.prepare(sql).run(...args);
          return { meta: { changes: info.changes, last_row_id: Number(info.lastInsertRowid) } };
        },
        async all() { return { results: sqlite.prepare(sql).all(...args) }; },
        async first() { return sqlite.prepare(sql).get(...args) || null; },
      };
    },
    async batch(statements) {
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      return results;
    },
  };
}

async function setup() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE posts (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, content TEXT, attachments TEXT,
      mask INTEGER DEFAULT 0, mask_reason TEXT, lock INTEGER DEFAULT 0, announcement INTEGER DEFAULT 0,
      reply_to INTEGER, repost_to INTEGER, tags TEXT, tags_generated_at TEXT, group_id TEXT,
      group_announcement INTEGER DEFAULT 0, created_at TEXT, scheduled_at TEXT, language TEXT,
      genres TEXT, extraction_version INTEGER DEFAULT 0, age_rating INTEGER DEFAULT 0,
      reply_control TEXT DEFAULT 'everyone',
      like_count INTEGER NOT NULL DEFAULT 0, star_count INTEGER NOT NULL DEFAULT 0,
      repost_count INTEGER NOT NULL DEFAULT 0, reply_count INTEGER NOT NULL DEFAULT 0,
      recommendation_penalty REAL NOT NULL DEFAULT 0,
      impression_view_count INTEGER NOT NULL DEFAULT 0,
      impression_reaction_count INTEGER NOT NULL DEFAULT 0,
      impression_detail_count INTEGER NOT NULL DEFAULT 0,
      impression_raw_count INTEGER NOT NULL DEFAULT 0, post_options TEXT NOT NULL DEFAULT '{}'
    );
    CREATE TABLE reposts (user_id INTEGER, post_id INTEGER, created_at TEXT, PRIMARY KEY(user_id,post_id));
    CREATE TABLE likes (user_id INTEGER, post_id INTEGER, created_at TEXT, PRIMARY KEY(user_id,post_id));
    CREATE TABLE stars (user_id INTEGER, post_id INTEGER, created_at TEXT, PRIMARY KEY(user_id,post_id));
    CREATE TABLE group_memberships (
      group_id TEXT, user_id INTEGER, status TEXT DEFAULT 'active'
    );
    CREATE TABLE users (
      id INTEGER PRIMARY KEY, shadow INTEGER DEFAULT 0, settings TEXT, freeze TEXT, account_operation TEXT
    );
    CREATE TABLE follows (
      follower_id INTEGER NOT NULL, following_id INTEGER NOT NULL, created_at TEXT
    );
  `);

  sqlite.exec(readFileSync(path.join(__dirname, '../../../workers/d1-proxy/migrations/0079_recommendation_repost_value.sql'), 'utf8'));
  const workerUrl = pathToFileURL(path.join(__dirname, '../../../workers/d1-proxy/src/index.js')).href;
  const worker = (await import(workerUrl)).default;
  const env = { DB: d1Binding(sqlite), AUTH_TOKEN: 'test-token' };
  async function call(method, requestPath, body, token = 'test-token') {
    const response = await worker.fetch(new Request(`https://d1-proxy.test${requestPath}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    }), env, {});
    return { status: response.status, body: await response.json() };
  }
  const D1Adapter = require('./d1/D1Adapter');
  const requests = [];
  const adapter = new D1Adapter({
    workerUrl:'https://d1-proxy.test',authToken:'test-token',
    fetch: (url,options) => {
      requests.push(new URL(url).pathname);
      return worker.fetch(new Request(url,options),env,{});
    },
  });
  return { sqlite, call, adapter, requests };
}

test('おすすめ候補に reply_count と recommendation_penalty が含まれる', async () => {
  const { sqlite, call } = await setup();
  sqlite.prepare(`INSERT INTO posts
    (id, user_id, content, tags, genres, created_at, like_count, star_count, repost_count, reply_count, recommendation_penalty)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(10, 2, 'candidate', '[]', '[]', '2026-12-01T00:00:00.000Z', 3, 4, 5, 7, 0.5);

  const res = await call('GET', '/posts/recommended/candidates?viewerId=1&limit=30');
  assert.equal(res.status, 200);
  assert.equal(res.body.posts.length, 1);
  const candidate = res.body.posts[0];
  assert.equal(candidate.id, 10);
  assert.equal(candidate.like_count, 3);
  assert.equal(candidate.star_count, 4);
  assert.equal(candidate.repost_count, 5);
  assert.equal(candidate.reply_count, 7);
  assert.equal(candidate.recommendation_penalty, 0.5);
});

test('おすすめ候補は未フォローの鍵・検索除外著者を除き、フォロー中の鍵著者は残す', async () => {
  const { sqlite, call } = await setup();
  const insertUser = sqlite.prepare('INSERT INTO users (id, shadow, settings) VALUES (?, ?, ?)');
  insertUser.run(2, 0, '{}');
  insertUser.run(3, 1, '{}');
  insertUser.run(4, 0, '{"lock":true}');
  insertUser.run(5, 0, '{"lock":true}');
  insertUser.run(6, 0, '{}');
  sqlite.prepare('INSERT INTO follows (follower_id, following_id, created_at) VALUES (?, ?, ?)')
    .run(1, 5, '2026-12-01T00:00:00.000Z');
  const insertPost = sqlite.prepare(`INSERT INTO posts
    (id, user_id, content, tags, genres, created_at)
    VALUES (?, ?, ?, '[]', '[]', ?)`);
  insertPost.run(10, 2, 'public', '2026-12-01T00:00:00.000Z');
  insertPost.run(11, 3, 'shadowed', '2026-12-01T00:01:00.000Z');
  insertPost.run(12, 4, 'locked', '2026-12-01T00:02:00.000Z');
  insertPost.run(13, 5, 'locked but followed', '2026-12-01T00:03:00.000Z');
  insertPost.run(14, 6, 'locked post', '2026-12-01T00:04:00.000Z');
  sqlite.prepare('UPDATE posts SET lock = 1 WHERE id = 14').run();

  const res = await call('GET', '/posts/recommended/candidates?viewerId=1&limit=30');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.posts.map((post) => post.id), [13, 10]);
});

test('おすすめ候補は未ログインでも鍵・検索除外著者を除く', async () => {
  const { sqlite, call } = await setup();
  const insertUser = sqlite.prepare('INSERT INTO users (id, shadow, settings) VALUES (?, ?, ?)');
  insertUser.run(2, 0, '{}');
  insertUser.run(3, 1, '{}');
  insertUser.run(4, 0, '{"lock":true}');
  const insertPost = sqlite.prepare(`INSERT INTO posts
    (id, user_id, content, tags, genres, created_at)
    VALUES (?, ?, ?, '[]', '[]', ?)`);
  insertPost.run(10, 2, 'public', '2026-12-01T00:00:00.000Z');
  insertPost.run(11, 3, 'shadowed', '2026-12-01T00:01:00.000Z');
  insertPost.run(12, 4, 'locked', '2026-12-01T00:02:00.000Z');

  const res = await call('GET', '/posts/recommended/candidates?limit=30');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.posts.map((post) => post.id), [10]);
});

test('おすすめ候補の表示済み除外はD1のLIMITより前に適用する', async () => {
  const { sqlite, call } = await setup();
  sqlite.prepare('INSERT INTO users (id,shadow,settings) VALUES (2,0,?)').run('{}');
  const insert = sqlite.prepare('INSERT INTO posts (id,user_id,content,created_at) VALUES (?,2,?,?)');
  for (let id = 1; id <= 8; id++) insert.run(id,'fixture','2026-01-01T00:00:00Z');
  const path = '/posts/recommended/candidates?viewerId=1&limit=2';
  const known = [8,7,6,5];
  const next = await call('POST',path,{present_ids:known});
  assert.equal(next.status,200);
  assert.deepEqual(next.body.ids,[4,3]);
  assert.deepEqual((await call('GET',path)).body.ids,[8,7]);
  assert.equal((await call('POST',path,{present_ids:['1']})).status,400);
});

test('recommendation evidence uses published canonical wrappers and bounded distinct public actor activity', async () => {
  const {sqlite, call, adapter, requests} = await setup();
  const now = Date.now();
  const at = offset => new Date(now + offset).toISOString();
  for (let id=2;id<=19;id++) sqlite.prepare("INSERT INTO users(id,settings) VALUES (?, '{}')").run(id);
  sqlite.prepare('INSERT INTO posts (id,user_id,impression_view_count,impression_reaction_count,impression_detail_count,impression_raw_count) VALUES (1,2,50,9,4,20000)').run();
  const wrapper=sqlite.prepare('INSERT INTO posts(id,user_id,repost_to,created_at,content,attachments,scheduled_at,post_options) VALUES (?,?,?,?,?,?,?,?)');
  const put=(id,actor,source,offset,content='',attachments=null,scheduled=null,options='{}')=>wrapper.run(id,actor,source,at(offset),content,attachments,scheduled,options);
  for(let actor=3;actor<=13;actor++) put(100+actor,actor,1,-actor*100);
  put(120,3,1,-10); // duplicate physical wrapper
  put(121,2,1,-1); // self
  put(122,14,1,-1,'',null,at(99999));
  put(123,15,1,-1,'quote');
  put(124,16,1,-1,'','[{"url":"image"}]');
  put(125,17,1,-1,'',null,null,'{"visibility":"followers"}');
  sqlite.prepare("UPDATE users SET shadow=1 WHERE id=18").run();
  sqlite.prepare("UPDATE users SET freeze='blocked' WHERE id=19").run();
  put(126,18,1,-1); put(127,19,1,-1);
  sqlite.prepare("INSERT INTO reposts(user_id,post_id,created_at) VALUES (14,1,?)").run(at(0)); // relation without wrapper
  for(let p=2;p<=45;p++) {
    sqlite.prepare("INSERT INTO posts(id,user_id,content) VALUES (?,2,'target')").run(p);
    put(200+p,3,p,-100000);
  }
  put(300,4,2,-31*86400000); put(301,4,3,-100000);
  const result = await call('POST','/posts/recommended/value',{ids:[1,1,999]});
  assert.equal(result.status,200);
  assert.deepEqual(result.body, [{
    id:1,reach:50,reactors:9,details:4,sourceId:null,sharerRecentCount:0,
    reposts:[{actorId:3,recentCount:32},{actorId:4,recentCount:2},...[5,6,7,8,9,10].map(actorId=>({actorId,recentCount:1}))],
  }]);
  const evidence = await adapter.getRecommendationValueEvidence([{id:1},{id:1},{id:999}]);
  const {id,...expected}=result.body[0];
  assert.deepEqual(evidence,new Map([[1,expected]]));
  assert.deepEqual(requests,['/posts/recommended/value']);
  const windows=(await call('POST','/posts/recommended/value',{ids:[103,123,124,122,125]})).body;
  assert.equal(windows.find(row=>row.id===103).sourceId,1);
  assert.equal(windows.find(row=>row.id===103).sharerRecentCount,32);
  for(const id of [123,124,122]) assert.equal(windows.find(row=>row.id===id).sourceId,null);
  assert.equal(windows.find(row=>row.id===125).sourceId,1,'private wrapper identity is distinct from global evidence');
  sqlite.prepare('DELETE FROM posts WHERE id IN (103,120)').run();
  const removed = await call('POST','/posts/recommended/value',{ids:[1]});
  assert.deepEqual(removed.body[0].reposts.map(r=>r.actorId),[4,5,6,7,8,9,10,11]);
  put(128,3,1,0);
  const toggled=await call('POST','/posts/recommended/value',{ids:[1]});
  assert.equal(toggled.body[0].reposts.filter(r=>r.actorId===3).length,1);
  assert.equal((await call('POST','/posts/recommended/value',{ids:Array(1201).fill(1)})).status,400);
  assert.equal((await call('POST','/posts/recommended/value',{ids:['1']})).status,400);
  assert.deepEqual((await call('POST','/posts/recommended/value',{ids:[]})).body,[]);
  const plan=sqlite.prepare(`EXPLAIN QUERY PLAN SELECT user_id FROM posts
    WHERE repost_to=1 ORDER BY julianday(created_at) DESC,id DESC LIMIT 32`).all();
  assert.ok(plan.some(row=>row.detail.includes('idx_posts_repost_value_source')));
  assert.ok(!plan.some(row=>row.detail.includes('TEMP B-TREE')));
  const actorPlan=sqlite.prepare(`EXPLAIN QUERY PLAN SELECT repost_to FROM posts
    WHERE user_id=3 AND julianday(created_at)>=julianday('now','-30 days')
    ORDER BY julianday(created_at) DESC,id DESC LIMIT 64`).all();
  assert.ok(actorPlan.some(row=>row.detail.includes('idx_posts_repost_value_actor')));
});

test('physical source and recent-author caps precede visibility and article filtering', async () => {
  const {sqlite,call}=await setup();
  for(let id=2;id<=4;id++) sqlite.prepare("INSERT INTO users(id,settings) VALUES (?, '{}')").run(id);
  sqlite.prepare("INSERT INTO posts(id,user_id,content) VALUES (1,2,'original')").run();
  const now=Date.now();
  const insert=sqlite.prepare("INSERT INTO posts(id,user_id,repost_to,created_at,content,post_options) VALUES (?,?,?,?,?,?)");
  insert.run(2,3,1,new Date(now-2000).toISOString(),'','{}');
  insert.run(3,4,1,new Date(now-1000).toISOString(),'','{"isArticle":true}');
  for(let i=0;i<40;i++) insert.run(10+i,4,1,new Date(now+i).toISOString(),'quote','{}');
  for(let i=0;i<64;i++) insert.run(100+i,3,null,new Date(now+i).toISOString(),'own','{}');
  const {body}=await call('POST','/posts/recommended/value',{ids:[1,2,3]});
  assert.deepEqual(body.find(row=>row.id===1).reposts,[]);
  assert.equal(body.find(row=>row.id===2).sourceId,1);
  assert.equal(body.find(row=>row.id===2).sharerRecentCount,0);
  assert.equal(body.find(row=>row.id===3).sourceId,null);
});

test('author opportunity exposure counts use recent post cohorts, not raw views or account age', async () => {
  const {sqlite, call} = await setup();
  sqlite.exec('CREATE INDEX idx_posts_user_created_id_desc ON posts(user_id,created_at DESC,id DESC)');
  const put = sqlite.prepare('INSERT INTO posts (id,user_id,created_at,impression_view_count,impression_raw_count) VALUES(?,?,?,?,?)');
  const recently = new Date(Date.now()-86400000).toISOString();
  const old = new Date(Date.now()-31*86400000).toISOString();
  put.run(1,1,recently,12,1000);put.run(2,1,recently,9,9999);put.run(3,1,old,777,777);put.run(4,2,recently,111,111);
  const res = await call('POST','/posts/recommended/author-exposure',{ids:[1,1,2,3]});
  assert.equal(res.status,200);assert.deepEqual(res.body,[{user_id:1,views:21},{user_id:2,views:111}]);
  assert.equal((await call('POST','/posts/recommended/author-exposure',{ids:Array.from({length:257},(_,i)=>i+1)})).status,400);
  assert.equal((await call('POST','/posts/recommended/author-exposure',{ids:[1]},'wrong-token')).status,401);
  const plan=sqlite.prepare(`EXPLAIN QUERY PLAN SELECT user_id,SUM(impression_view_count) AS views FROM posts
    WHERE user_id IN (SELECT value FROM json_each(?)) AND created_at >= date('now','-30 days')
      AND julianday(created_at) > julianday('now','-30 days') GROUP BY user_id`).all('[1,2]');
  assert.ok(plan.some(row=>/SEARCH posts USING INDEX .*\(user_id=\? AND /.test(row.detail)),JSON.stringify(plan));
});

test('candidate response includes exact historical reaction state without an extra D1 batch request', async()=>{
  const {sqlite,call,adapter,requests}=await setup();
  sqlite.exec(`
    INSERT INTO users(id,shadow,settings) VALUES(2,0,'{}');
    INSERT INTO posts(id,user_id,content,tags,genres,created_at) VALUES(1,2,'one','[]','[]','2026-01-01T00:00:00Z'),(2,2,'two','[]','[]','2026-01-02T00:00:00Z');
    INSERT INTO likes VALUES(1,1,NULL);
    INSERT INTO stars VALUES(1,2,'2020-01-01');
  `);
  const result=await call('GET','/posts/recommended/candidates?viewerId=1&limit=20');
  assert.equal(result.status,200);
  const byId=new Map(result.body.posts.map(p=>[p.id,p]));
  assert.equal(byId.get(1).liked_by_me,true);
  assert.equal(byId.get(2).starred_by_me,true);
  await adapter.getRecommendedPostIds({viewerId:1,limit:2});
  assert.ok(requests.includes('/posts/recommended/candidates'));
  assert.ok(!requests.includes('/posts/reactions/batch'));
});
